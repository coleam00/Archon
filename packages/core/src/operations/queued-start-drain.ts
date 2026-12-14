/**
 * A drain of queued starts: what an operation that opens room for waiting work hands back
 * to the surface, so the starts that now fit are admitted at once rather than at the next
 * run end or wake pass. Raising a resource's limit needs it, and so does lifting a hold.
 *
 * Each surface fills it with the drain it already runs: the CLI drains the hosts its
 * install's trigger files name (`drainInstallHosts`), a server its own host. A start queued
 * for any other host waits for that host's own drain.
 */
import { z } from 'zod';

/** A drain that failed: its host, or none when a trigger file naming hosts did not read. */
export const queuedStartDrainFailureSchema = z.object({
  hostId: z.string().optional(),
  error: z.string(),
});

/** What a drain did: the hosts whose drain ran, and the drains that failed. A failed host is only in `failures`, so nothing reports it drained. */
export interface QueuedStartDrain {
  hostIds: string[];
  failures: z.infer<typeof queuedStartDrainFailureSchema>[];
}

/** An operation's deps that drain the queued starts this process drains. */
export interface QueuedStartDrainDeps {
  drainQueuedStarts(): Promise<QueuedStartDrain>;
}
