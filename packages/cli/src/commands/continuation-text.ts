/**
 * How the CLI reads a continuation: a wake pass's line per run, and who continues a run
 * `workflow answer` or `workflow signal` moved. Kept apart from the wake command so their text
 * does not load it.
 */
import type { RunContinuation } from '@archon/core/operations/answer-continuation';
import type { SignalContinuation } from '@archon/core/operations/event-wait-operations';
import type { SettledOutcome } from '@archon/core/workflows/continuation-outcome';
import {
  CLI_WORKFLOW_SURFACE,
  spellRunCommand,
  spellWorkflowCommand,
} from '@archon/workflows/deps';
import { needsOperator } from '@archon/workflows/schemas/continuation-refusal';
import { wakerCommandsText } from '@archon/workflows/no-waker-item';

/** Whether a continuation did what a wake pass asks of it; a refusal a later pass retries does. */
export function successful(outcome: SettledOutcome): boolean {
  return (
    outcome.deferError === undefined &&
    (outcome.kind === 'not-accepted' ||
      outcome.kind === 'waiting_for_capacity' ||
      outcome.kind === 'resource_busy' ||
      outcome.kind === 'run_limit_full' ||
      needsOperator(outcome) ||
      outcome.kind === 'other_home' ||
      (outcome.kind === 'accepted' && outcome.status !== 'failed'))
  );
}

export function describeOutcome(outcome: SettledOutcome): string {
  const observed =
    'observedStatus' in outcome ? `, observed ${outcome.observedStatus ?? 'run removed'}` : '';
  return `${outcome.runId}: ${outcome.kind}${'status' in outcome ? ` (${outcome.status}${observed})` : ''}${'reason' in outcome ? `: ${outcome.reason}` : ''}${'blocker' in outcome ? `: blocked by ${outcome.blocker.kind} ${outcome.blocker.id}` : ''}${needsOperator(outcome) || outcome.kind === 'other_home' ? `: ${outcome.message}` : ''}${'error' in outcome ? `: ${outcome.error}` : ''}${outcome.deferError ? `; deferral failed: ${outcome.deferError}` : ''}`;
}

/** Who continues an answered or signalled run, and what to do when no waker is known to. */
export function runContinuationText(continuation: RunContinuation): string {
  switch (continuation.kind) {
    case 'scheduled':
      return 'A waker on this install continues the run on its next pass.';
    case 'not_scheduled':
      return `No waker runs on this install, so nothing continues the run yet. Start one with ${wakerCommandsText(continuation.wakeWith)}, or continue this run with ${continuation.resumeCommand}.`;
    case 'waker_unknown':
      return `Whether a waker continues the run cannot be known here. If it stays paused, continue it with ${continuation.resumeCommand}, or start a waker with ${wakerCommandsText(continuation.wakeWith)}.`;
    case 'not_continuable':
      return `Continue it with ${continuation.resumeCommand}.`;
    case 'other_home':
      return continuation.message;
  }
}

/** How a signalled run continues, as the line under the signal's own. */
export function signalContinuationText(continuation: SignalContinuation): string {
  switch (continuation.kind) {
    // The CLI continues the run itself; a host that leaves it to a waker reports one of these.
    case 'scheduled':
    case 'not_scheduled':
    case 'waker_unknown':
    case 'not_continuable':
      return `Continuation: ${continuation.runId}: ${runContinuationText(continuation)}`;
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
