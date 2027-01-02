/** The one short form of a failure's text, for a list or a line that cannot carry all of it. */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';
import { startAndEnd } from './start-and-end';

const START_LENGTH = 100;
const END_LENGTH = 500;

/**
 * An error on one line: all of it, or when it is long its start and its end, with how much is
 * missing between them. The start names the step and how it ended. The end gets most of the
 * room: it is what the program said last.
 *
 * With `runId` the gap also names the command that shows all of it. Pass it only for an error
 * `workflow get` shows: it does not show the error of an attempt that was retried.
 */
export function shortError(error: string, runId?: string): string {
  const more =
    runId === undefined
      ? ''
      : `; all of it: ${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `get ${runId}`)}`;
  return startAndEnd(oneLine(error), { start: START_LENGTH, end: END_LENGTH, more });
}
