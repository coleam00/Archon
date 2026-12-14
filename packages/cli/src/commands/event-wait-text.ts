/**
 * How the CLI shows an event wait and its signal: the line `workflow get`, `workflow status`
 * and a run's pause output print for a run paused at an event wait, and how `workflow signal`
 * reads, with how the signalled run continues. The ref they print is the run's own
 * (`eventWaitRef`); nobody builds it by hand.
 */
import type { eventWaitOperationEntries } from '@archon/core/operations/event-wait-operations';
import { eventWaitRef, signalWaitCommand } from '@archon/workflows/attention-queue';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import { pausedEventWait } from '@archon/workflows/schemas/run-wait';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { signalContinuationText } from './continuation-text';
import type { OperationText } from './operator-operations';

/** The event wait `run` is paused at and how to signal it, or undefined when it sits at none. */
export function eventWaitLine(
  run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>
): string | undefined {
  const wait = pausedEventWait(run);
  const ref = eventWaitRef(run);
  if (wait === undefined || ref === undefined) return undefined;
  return `Waiting for event '${wait.event}' until ${wait.resumeAt}; signal it with: ${signalWaitCommand(CLI_WORKFLOW_SURFACE, ref)}`;
}

/** Print `run`'s event wait line under `Wait:`, when it sits at an event wait. */
export function printEventWaitLine(run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>): void {
  const line = eventWaitLine(run);
  if (line !== undefined) console.log(`  Wait:   ${line}`);
}

type EventWaitEntries = typeof eventWaitOperationEntries;

/** What each event-wait operation prints. */
export const EVENT_WAIT_OPERATION_TEXT: {
  [Name in keyof EventWaitEntries]: OperationText<EventWaitEntries[Name]>;
} = {
  'wait-signal': {
    text: async result =>
      `Signaled '${result.event}' on run ${result.runId}.\n${signalContinuationText(result.continuation)}`,
  },
};
