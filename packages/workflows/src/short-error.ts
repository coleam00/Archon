/** The one short form of a long text, for a list or a line that cannot carry all of it. */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';

/**
 * Text on one line: all of it, or when it is longer than `start` and `end` together its start and
 * its end, with how much is missing between them and `whole`, which says where all of it is.
 */
export function shortText(
  text: string,
  { start, end }: { start: number; end: number },
  whole = ''
): string {
  const line = oneLine(text);
  if (line.length <= start + end) return line;
  const missing = String(line.length - start - end);
  return `${line.slice(0, start)} …[${missing} characters left out${whole}]… ${line.slice(-end)}`;
}

/**
 * An error on one line (`shortText`). The start names the step and how it ended. The end gets most
 * of the room: it is what the program said last.
 *
 * With `runId` the gap also names the command that shows all of it. Pass it only for an error
 * `workflow get` shows: it does not show the error of an attempt that was retried.
 */
export function shortError(error: string, runId?: string): string {
  return shortText(
    error,
    { start: 100, end: 500 },
    runId === undefined
      ? ''
      : `; all of it: ${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `get ${runId}`)}`
  );
}
