/**
 * A stored AI preference of a user that cannot be used. The store returns it beside the
 * preferences, and the preferences route serves it as is.
 */
import { z } from 'zod';

export const storedAiPrefProblemSchema = z.object({
  part: z.enum(['tiers', 'aliases', 'default']),
  /** The one tier or alias at fault. Absent when the whole part is, and for the default. */
  name: z.string().optional(),
  /** `UserAiPrefsError.problem`, the sentence `archon doctor` prints. Names no provider or model. */
  problem: z.string(),
});

export type StoredAiPrefProblem = z.infer<typeof storedAiPrefProblemSchema>;
