import { z } from 'zod';

export const attentionStaleSchema = z.object({
  reasons: z.array(z.string().min(1)).min(1),
  detectedAt: z.string().datetime().optional(),
});
export type AttentionStale = z.infer<typeof attentionStaleSchema>;

export const attentionFactsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()])
);
export type AttentionFacts = z.infer<typeof attentionFactsSchema>;
