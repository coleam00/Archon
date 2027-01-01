/** Private provider session handles produced by nodes within one workflow run. */
import { z } from 'zod';

export const workflowRunNodeSessionSchema = z.object({
  workflow_run_id: z.string(),
  node_id: z.string(),
  provider: z.string(),
  provider_session_id: z.string(),
  // The turn the session ended on when its node completed. Null or absent when the provider
  // reports no turns, for a loop or group row, and for a row written before the column.
  provider_turn_id: z.string().nullish(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type WorkflowRunNodeSession = z.infer<typeof workflowRunNodeSessionSchema>;
