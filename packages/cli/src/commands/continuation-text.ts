/**
 * How the CLI reads a continuation's outcome: a wake pass's line per run, and how
 * `workflow signal` says the signalled run continues. Kept apart from the wake command so
 * the signal's text does not load it.
 */
import type { SignalContinuation } from '@archon/core/operations/event-wait-operations';
import type { SettledOutcome } from '@archon/core/workflows/continuation-outcome';
import {
  CLI_WORKFLOW_SURFACE,
  spellRunCommand,
  spellWorkflowCommand,
} from '@archon/workflows/deps';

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

/**
 * Who continues a run on a host that wakes none: a waker on the install, and the commands
 * (`wakeWith`) that start one. It does not claim a waker runs: a CLI cannot know.
 */
export function wakerElsewhereText(wakeWith: readonly string[]): string {
  return `a waker running on this install continues the run (start one with ${wakeWith.join(' or ')})`;
}

/** How a signalled run continues, as the line under the signal's own. */
export function signalContinuationText(continuation: SignalContinuation): string {
  switch (continuation.kind) {
    // The CLI continues the run itself; a server reports one of these two.
    case 'scheduled':
      return `Continuation: ${continuation.runId}: this host's next wake pass continues the run.`;
    case 'not_scheduled':
      return `Continuation: ${continuation.runId}: this host wakes no runs; ${wakerElsewhereText(continuation.wakeWith)}.`;
    default: {
      const recovery = successful(continuation) ? '' : `\n${signalRecoveryLine(continuation)}`;
      return `Continuation: ${describeOutcome(continuation)}${recovery}`;
    }
  }
}

/**
 * What moves a signalled run whose continuation did not succeed. A wake pass continues only a
 * run it has a cursor for, so it is promised only where one is left: a run that ended failed
 * has none, and a `failed` outcome may have failed the run (`outcome_unknown`) or left it
 * paused (`checkout_released`), which the outcome does not say.
 */
function signalRecoveryLine(outcome: SettledOutcome): string {
  const get = `\`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `get ${outcome.runId}`)}\``;
  const resume = `\`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', outcome.runId)}\``;
  if (outcome.kind === 'accepted' && outcome.status === 'failed')
    return `The signal stands; the run ended failed, and a wake does not continue it. Read why with ${get}, then resume it once the cause is fixed with ${resume}.`;
  if (outcome.kind === 'failed')
    return `The signal stands. Read the run's state with ${get}: a run still paused is continued by \`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, 'wake')}\`, a failed one by ${resume}.`;
  return `The signal stands; \`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, 'wake')}\` retries the continuation.`;
}
