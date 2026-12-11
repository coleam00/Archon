/**
 * Zod schemas for workflow run requests and dashboard types (enriched JOIN results).
 */
import { z } from '@hono/zod-openapi';

/** A signal names the event wait it is for by its event and its occurrence (`pauseId`). */
export const signalWorkflowWaitRequestSchema = z.object({
  event: z.string().min(1),
  occurrence: z.string().min(1),
  payload: z.unknown().optional(),
});

export type SignalWorkflowWaitRequest = z.infer<typeof signalWorkflowWaitRequestSchema>;

export * from '@archon/workflows/schemas/workflow-run-listing';
