/**
 * The `GET /api/dashboard/runs` response: dashboard rows, each with why a binding started it.
 * Only this list reads start receipts; the attention rows stay plain `DashboardWorkflowRun`.
 * Beside it, the query of `GET /api/dashboard/starts`, whose response core owns
 * (`listedStartsSchema`).
 */
import { z } from '@hono/zod-openapi';
import { instantSchema } from '@archon/workflows/schemas/instant';
import { startCauseSchema } from '@archon/workflows/schemas/resource-start';
import { startOriginWithTextSchema } from '@archon/workflows/schemas/start-origin-text';
import {
  awaitingExecutionFieldSchema,
  dashboardRunsQuerySchema,
  dashboardWorkflowRunSummarySchema,
} from './workflow.schemas';

export const START_CAUSE_SCHEMA_NAME = 'StartCause';
export const startCauseApiSchema = startCauseSchema.meta({ id: START_CAUSE_SCHEMA_NAME });
const startOriginFieldSchema = startOriginWithTextSchema
  .extend({
    // The same null arm as `attention`: without it the generated union erases to `unknown`.
    cause: z.union([startCauseApiSchema, z.literal(null)]).openapi({
      anyOf: [
        { $ref: `#/components/schemas/${START_CAUSE_SCHEMA_NAME}` },
        { type: 'object', nullable: true, enum: [null] },
      ],
    }),
  })
  .openapi('RunStartOrigin')
  .nullable();

/** A run as `GET /api/dashboard/runs` lists it: a dashboard row without its input payloads, and why a binding started it. */
export const listedWorkflowRunSchema = dashboardWorkflowRunSummarySchema
  .extend({
    start_origin: startOriginFieldSchema,
    awaiting_execution: awaitingExecutionFieldSchema,
    launch_error: z.string().nullable().openapi({
      description:
        'What failed a run that could not launch, such as its worktree setup: the error it recorded, on one line and shortened. Null for a run that launched; `GET /api/workflows/runs/{runId}` says what failed that one.',
    }),
  })
  .openapi('ListedWorkflowRun');

/** GET /api/dashboard/runs response. */
export const dashboardRunsResponseSchema = z
  .object({
    runs: z.array(listedWorkflowRunSchema),
    total: z.number(),
    counts: z.object({
      all: z.number(),
      running: z.number(),
      completed: z.number(),
      failed: z.number(),
      cancelled: z.number(),
      pending: z.number(),
      paused: z.number(),
    }),
  })
  .openapi('DashboardRunsResponse');

/** GET /api/dashboard/starts query params. */
export const dashboardStartsQuerySchema = dashboardRunsQuerySchema
  .pick({ codebaseId: true, limit: true, offset: true })
  .extend({
    search: z.string().optional().openapi({
      description:
        'Keep only the starts whose workflow name, message, project name, item key or item title contains this text, or whose id starts with it. Every character is literal; the case of ASCII letters is ignored.',
    }),
    refusedAfter: instantSchema.optional().openapi({
      description:
        'Keep only the refused starts refused at or after this time, an ISO date. It leaves the waiting ones alone.',
    }),
  });
