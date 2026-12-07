/**
 * Stored entries a write to a user's tiers or aliases removed because they were not valid,
 * by name and never by value. The store returns it, and the preference routes serve it as is.
 */
import { z } from '@hono/zod-openapi';

export const droppedUserAiPrefsSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('entries'), names: z.array(z.string()).min(1) }),
  /** The column was not a JSON object, so it had no names to report. */
  z.object({ kind: z.literal('all') }),
]);

export type DroppedUserAiPrefs = z.infer<typeof droppedUserAiPrefsSchema>;
