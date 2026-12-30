/** The one short form of a failure's text, for a list or a line that cannot carry all of it. */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';

const WHOLE_LENGTH = 600;
const START_LENGTH = 200;
const END_LENGTH = 400;

/**
 * Run `runId`'s error on one line: all of it, or when it is long its start and its end, with
 * how much is missing between them and the command that shows it. Both ends stay because the
 * start names the step and how it ended, and the end is often what to do about it.
 */
export function shortError(error: string, runId: string): string {
  const line = oneLine(error);
  if (line.length <= WHOLE_LENGTH) return line;
  const missing = String(line.length - START_LENGTH - END_LENGTH);
  const get = spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `get ${runId}`);
  return `${line.slice(0, START_LENGTH)} …[${missing} characters left out; all of it: ${get}]… ${line.slice(-END_LENGTH)}`;
}
