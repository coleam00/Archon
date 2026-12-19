/**
 * A drain of queued starts: what an operation that opens room for waiting work hands back
 * to the surface, so the starts that now fit are admitted at once rather than at the next
 * run end or wake pass. Raising a resource's limit needs it, and so does withdrawing a hold.
 *
 * Each surface fills it with the drain it already runs: the CLI drains the hosts its
 * install's trigger files name (`drainInstallHosts`), a server its own host. A start queued
 * for any other host waits for that host's own drain.
 *
 * This module also owns how a drain is reported, so every surface reports it the same:
 * how a raw drain becomes the report (`queuedStartDrainOf`), how a failure is explained
 * (`drainFailureReasons`), and which waiting hosts it did not cover (`undrainedHosts`).
 * The same explanation is the cause a host's failed drain records for attention
 * (`recordHostDrain`).
 */
import { z } from 'zod';
import { redactCredentialText } from '@archon/paths/credential-redaction';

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

/**
 * The messages behind drain failures, for whoever reads them. The store keeps only the
 * failed stage because configuration and provider errors can carry credentials, so the
 * text is redacted by `redactCredentialText` before it is shown.
 * Flattens the nested `AggregateError`s the drain builds (`ResourceStartDrainError` among
 * them), whose own message is only a count.
 */
export function drainFailureReasons(errors: readonly unknown[]): string {
  const messages = (error: unknown): string[] =>
    error instanceof AggregateError
      ? error.errors.flatMap(messages)
      : [error instanceof Error ? error.message : String(error)];
  return errors
    .flatMap(messages)
    .map(message => redactCredentialText(message))
    .join('; ');
}

/**
 * A drain as an operation reports it (`QueuedStartDrain`), from the hosts it ran and the
 * errors they threw: the hosts that drained, leaving out each whose drain failed, and each
 * failure explained by `drainFailureReasons`.
 */
export function queuedStartDrainOf(drain: {
  hostIds: readonly string[];
  failures: readonly { hostId?: string; error: unknown }[];
}): QueuedStartDrain {
  const failed = new Set(drain.failures.map(failure => failure.hostId));
  return {
    hostIds: drain.hostIds.filter(hostId => !failed.has(hostId)),
    failures: drain.failures.map(failure => ({
      ...(failure.hostId === undefined ? {} : { hostId: failure.hostId }),
      error: drainFailureReasons([failure.error]),
    })),
  };
}

/**
 * The `waiting` hosts `drain` did not cover, once each in first-seen order. A failed host is
 * covered, because its failure carries the retry; an undrained host waits for its own
 * host's drain.
 */
export function undrainedHosts(waiting: Iterable<string>, drain: QueuedStartDrain): string[] {
  const covered = new Set([
    ...drain.hostIds,
    ...drain.failures.flatMap(failure => (failure.hostId === undefined ? [] : [failure.hostId])),
  ]);
  return [...new Set(waiting)].filter(hostId => !covered.has(hostId));
}
