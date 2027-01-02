/**
 * A drain of queued starts: what an operation that opens room for waiting work hands back
 * to the surface, so the starts that now fit are admitted at once rather than at the next
 * run end or wake pass. Raising a resource's limit needs it, and so does withdrawing a hold.
 *
 * Each surface fills it with the drain it already runs: the CLI drains the hosts its
 * install covers (`drainInstallHosts`), a server its own host. A start queued
 * for any other host waits for that host's own drain.
 *
 * This module also owns how a drain is reported, so every surface reports it the same:
 * how a raw drain becomes the report (`queuedStartDrainOf`), with the starts it refused and
 * those it put back to be tried again apart from its failures, how a drain that throws becomes
 * a report too (`reportedDrain`), how a failure is explained (`drainFailureReasons`), and which
 * waiting hosts it did not cover (`undrainedHosts`).
 * The same explanation is the cause a host's failed drain records for attention
 * (`recordHostDrain`), without the refused starts, which attention lists as themselves.
 */
import { z } from 'zod';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { refusedStartSchema } from '@archon/workflows/attention-queue';
import { refusedStartReportLines } from '@archon/workflows/attention-text';
import type { RefusedStartFields } from '@archon/workflows/refused-start';
import {
  preparationRetryText,
  type RetryingStart,
  retryingStartSchema,
} from '@archon/workflows/schemas/preparation-retry';
import { startText } from '@archon/workflows/start-commands';
import { drainCommand } from '@archon/workflows/trigger-commands';
import { drainFault } from '../workflows/resource-start-drain-error';

/**
 * A drain that failed: its host, or none when a trigger file naming hosts did not read, or, with
 * `notRun`, when the drain threw before its first host, so it drained none.
 */
export const queuedStartDrainFailureSchema = z.object({
  hostId: z.string().optional(),
  notRun: z.literal(true).optional(),
  error: z.string(),
});

/**
 * A start a drain refused, as attention names one, with attention's own `lines` on it: what was
 * refused and why, the fix, and the command that starts it again.
 */
export const queuedStartRefusedSchema = refusedStartSchema
  .omit({ causedBy: true })
  .extend({ lines: z.array(z.string()) });

/** A start a drain put back to be prepared again, with `lines`: when, by what, and why. */
export const queuedStartRetryingSchema = retryingStartSchema.extend({
  lines: z.array(z.string()),
});

/** The cause comes last: it may end in its own period. */
const retryingStartLines = (start: RetryingStart): string[] => [
  `${startText(start)} (${start.workflow}) was not prepared. Nothing of it ran, and it is ${preparationRetryText(start.retry)}, by a server or wake watch that drains host ${start.hostId}, or by: ${drainCommand(start.hostId)}`,
  `The cause: ${start.problem}`,
];

/**
 * What a drain did: the hosts whose drain ran, the starts it refused, those it put back to be
 * prepared again (`retryingStarts`), and the drains that failed.
 * A failed host is only in `failures`, so nothing reports it drained. A refused start is only in
 * `refusedStarts`: its host drained, and draining it again starts nothing.
 */
export interface QueuedStartDrain {
  hostIds: string[];
  refusedStarts: z.infer<typeof queuedStartRefusedSchema>[];
  retryingStarts: z.infer<typeof queuedStartRetryingSchema>[];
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
 * errors they threw: the hosts that drained, leaving out each whose drain failed, each start
 * refused or put back to be tried again, and each failure a later drain can clear
 * (`drainFault`), explained by `drainFailureReasons`.
 */
export function queuedStartDrainOf(drain: {
  hostIds: readonly string[];
  refusedStarts: readonly RefusedStartFields[];
  retryingStarts: readonly RetryingStart[];
  failures: readonly { hostId?: string; notRun?: true; error: unknown }[];
}): QueuedStartDrain {
  const failures = drain.failures.flatMap(({ hostId, notRun, error }) => {
    const fault = drainFault(error);
    return fault === undefined ? [] : [{ hostId, notRun, fault }];
  });
  const failed = new Set(failures.map(failure => failure.hostId));
  return {
    hostIds: drain.hostIds.filter(hostId => !failed.has(hostId)),
    refusedStarts: drain.refusedStarts.map(start => ({
      ...start,
      lines: refusedStartReportLines(start),
    })),
    retryingStarts: drain.retryingStarts.map(start => ({
      ...start,
      lines: retryingStartLines(start),
    })),
    failures: failures.map(({ hostId, notRun, fault }) => ({
      ...(hostId === undefined ? {} : { hostId }),
      ...(notRun === undefined ? {} : { notRun }),
      error: drainFailureReasons([fault]),
    })),
  };
}

/**
 * Run the drain that follows a written change, and report it. The change stands whatever the
 * drain does, so a throw from `drain`, which includes building the host it drains through, is
 * reported as a failure (`notRun`) rather than thrown over the change's result.
 */
export async function reportedDrain(
  drain: () => Promise<Parameters<typeof queuedStartDrainOf>[0]>
): Promise<QueuedStartDrain> {
  try {
    return queuedStartDrainOf(await drain());
  } catch (error) {
    return queuedStartDrainOf({
      hostIds: [],
      refusedStarts: [],
      retryingStarts: [],
      failures: [{ notRun: true, error }],
    });
  }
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
