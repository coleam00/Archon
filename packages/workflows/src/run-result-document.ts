/**
 * One run's returned result as a script reads it by id (`archon workflow result`, the
 * `archon:script` `runResult()` export): the run's fields as an item read lists them,
 * with the result `readCompletedRunResult` gives it, the one a `result_of` input reads.
 * It sits apart from run-result.ts, which item-read.ts imports.
 */
import type { z } from 'zod';
import { itemRunFields, runFieldsSchema } from './item-read';
import { readCompletedRunResult, runResultReadSchema } from './run-result';
import type { WorkflowRun } from './schemas/workflow-run';
import type { TerminalRecordEvent } from './terminal-record';

export const runResultSchema = runFieldsSchema.extend({
  /**
   * The value the run's `returns:` node gave (`kind: 'result'`), or why it has none
   * (`kind: 'none'`): it has not completed, it declares no `returns:`, or its result
   * is unavailable or text past the output cap.
   */
  result: runResultReadSchema,
});
export type RunResult = z.infer<typeof runResultSchema>;

/** Throws when the run's terminal record does not parse: an unreadable record is not "no result". */
export function runResultOf(run: WorkflowRun, events: readonly TerminalRecordEvent[]): RunResult {
  return { ...itemRunFields(run), result: readCompletedRunResult(run, events) };
}
