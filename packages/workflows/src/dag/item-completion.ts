/**
 * What the write that completes a top-level run records about its item beside the status:
 * the result its asks-settled bindings will read, and the stop or end its ending causes.
 */
import type { WorkflowDeps } from '../deps';
import { itemFate } from '../completed-outcome';
import type { JsonValue } from '../output-ref';
import {
  asksResultMetadata,
  itemStoppedMetadata,
  type UnreadTriggerFileReport,
} from '../schemas/run-metadata';
import type { ReturnedResult, RunTerminalContext } from './run-terminal';

/** The asking run's result, kept on its row for the bindings its settled asks start. */
export function keptAsksResult(
  completion: Parameters<WorkflowDeps['store']['completeWorkflowRun']>[3],
  value: JsonValue | undefined
): Record<string, string> {
  return completion?.asks === undefined || value === undefined ? {} : asksResultMetadata(value);
}

/** What the completing write records about the run's item: a stop, an end, or nothing. */
export type ItemCompletion =
  | { readonly stop: Record<string, unknown> }
  | { readonly end: { readonly reason: string; readonly node: string } };

/**
 * What this completion records about its item, by `itemFate`: the stop when the run left no
 * ask or wait and its outcome does not end the item, so the attention queue lists the item
 * until a newer step starts on it (a stage its end started is such a step once its run
 * exists); the end when its outcome finishes the item (`returns.ends`); undefined when the
 * run left an ask or a wait, observes the item, or is not a top-level run on an item. A
 * declared `returns.summary` is read from the result, which is read for it.
 *
 * `unread` are the trigger files that did not read and may bind this end (`RunEndedStarts`):
 * a start may be missing, so unless the run ends its item, it records a stop naming them
 * (`handOffIncomplete`) whatever its fate. The stop shows once nothing else moves the item,
 * like any stop: after its asks or waits close, or not at all once a step follows.
 */
export function itemCompletion(
  { workflow, workflowRun }: Pick<RunTerminalContext, 'workflow' | 'workflowRun'>,
  { outcome, asks, waits }: ReturnedResult,
  result: JsonValue | undefined,
  unread: readonly UnreadTriggerFileReport[]
): ItemCompletion | undefined {
  if (workflowRun.parent_run_id !== null || workflowRun.item_id === null) return undefined;
  const fate = itemFate(workflow, outcome?.value, {
    asks: (asks?.length ?? 0) > 0,
    waits: (waits?.length ?? 0) > 0,
  });
  const field = workflow.result?.summary;
  const value =
    field !== undefined && result !== null && typeof result === 'object' && !Array.isArray(result)
      ? result[field]
      : undefined;
  const summary = typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  const handOff = unread.length > 0 ? { handOffIncomplete: [...unread] } : {};
  // An outcome is read only from a completed returns node, so both are set for an end.
  if (fate !== 'ends' || outcome === undefined || workflow.returns === undefined)
    return fate === 'stops' || unread.length > 0
      ? { stop: itemStoppedMetadata(summary, handOff) }
      : undefined;
  const reason = `Workflow '${workflow.name}' ended the item with outcome '${outcome.value}'`;
  return {
    end: { reason: summary === null ? reason : `${reason}: ${summary}`, node: workflow.returns },
  };
}
