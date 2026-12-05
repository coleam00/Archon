import { z } from 'zod';

const label = z.string().min(1).max(80);
const name = z.string().min(1);
const evidenceCase = z.object({ missId: z.uuid(), conversationId: name });
export const routeSuggestionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('route'),
    label,
    workflowName: name,
    cases: z.array(evidenceCase.extend({ runId: name })).min(3),
  }),
  z.object({
    kind: z.literal('agent'),
    label,
    workflowNames: z.array(name).min(2),
    cases: z.array(evidenceCase.extend({ runIds: z.array(name).min(2) })).min(3),
  }),
]);

export type RouteSuggestion = z.infer<typeof routeSuggestionSchema>;
