import { z } from 'zod';

/**
 * A start's id as a read reports it (`startIdOf`): null only for a start an older binary recorded
 * without one, which its receipt and binding name, and for a binding that matched nothing.
 */
export const startIdSchema = z
  .string()
  .nullable()
  .describe("The start's id, which its run has too; null for one an older version recorded");
