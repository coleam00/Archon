/**
 * How the CLI reads a continuation's outcome: a wake pass's line per run, and how
 * `workflow signal` says the signalled run continues. Kept apart from the wake command so
 * the signal's text does not load it.
 */
import type { SignalContinuation } from '@archon/core/operations/event-wait-operations';
import type { SettledOutcome } from '@archon/core/workflows/continuation-outcome';

/** Whether a continuation did what a wake pass asks of it; a refusal a later pass retries does. */
export function successful(outcome: SettledOutcome): boolean {
  return (
    outcome.deferError === undefined &&
    (outcome.kind === 'not-accepted' ||
      outcome.kind === 'waiting_for_capacity' ||
      outcome.kind === 'resource_busy' ||
      outcome.kind === 'run_limit_full' ||
      (outcome.kind === 'accepted' && outcome.status !== 'failed'))
  );
}

export function describeOutcome(outcome: SettledOutcome): string {
  const observed =
    'observedStatus' in outcome ? `, observed ${outcome.observedStatus ?? 'run removed'}` : '';
  return `${outcome.runId}: ${outcome.kind}${'status' in outcome ? ` (${outcome.status}${observed})` : ''}${'reason' in outcome ? `: ${outcome.reason}` : ''}${'blocker' in outcome ? `: blocked by ${outcome.blocker.kind} ${outcome.blocker.id}` : ''}${'error' in outcome ? `: ${outcome.error}` : ''}${outcome.deferError ? `; deferral failed: ${outcome.deferError}` : ''}`;
}

/** How a signalled run continues, as the line under the signal's own. */
export function signalContinuationText(continuation: SignalContinuation): string {
  switch (continuation.kind) {
    // The CLI continues the run itself; a server reports one of these two.
    case 'scheduled':
      return `Continuation: ${continuation.runId}: this host's next wake pass continues the run.`;
    case 'not_scheduled':
      return `Continuation: ${continuation.runId}: this host wakes no runs; archon workflow wake or a server continues the run.`;
    default: {
      const retry = successful(continuation)
        ? ''
        : '\nThe signal stands; archon workflow wake retries the continuation.';
      return `Continuation: ${describeOutcome(continuation)}${retry}`;
    }
  }
}
