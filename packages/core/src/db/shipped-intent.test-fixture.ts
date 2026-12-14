/**
 * The keys and strictness of v0.11.1's `resourceStartBindingIntentSchema`, which parses the
 * `intent` column. A shipped reader, so it is frozen here, never derived from today's schema:
 * a test that checks what older binaries read of a stored start parses with it.
 */
import { z } from 'zod';

export const shippedIntentSchema = z
  .object({
    bindingId: z.string().min(1),
    bindingRevision: z.string().min(1).nullable(),
    hostId: z.string().min(1),
    runAsUserId: z.string().min(1),
    resource: z.string().min(1),
    capacity: z.number().int().min(1),
    overlap: z.enum(['skip', 'queue']),
    launch: z
      .object({
        cwd: z.string().min(1),
        workflowName: z.string().min(1),
        inputs: z.record(z.string(), z.unknown()),
        discoveryCwd: z.string().min(1).optional(),
        configSource: z.string().min(1).optional(),
        isolation: z.object({ kind: z.string() }).passthrough(),
      })
      .strict(),
  })
  .strict();
