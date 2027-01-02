/**
 * What the write that completes a top-level run records about its item beside the status:
 * the result its asks-settled bindings will read, and the stop or end its ending causes.
 */
import type { WorkflowDeps } from '../deps';
import { itemFate } from '../completed-outcome';
import { maskFailureText } from '../failure-text';
import type { JsonValue } from '../output-ref';
import {
  asksResultMetadata,
  itemStoppedMetadata,
  type TriggerFileReport,
} from '../schemas/run-metadata';
import { returnedSummaryMetadata } from '../schemas/returned-summary';
import type { ReturnedResult, RunTerminalContext } from './run-terminal';

/** The asking run's result, kept on its row for the bindings its settled asks start. */
export function keptAsksResult(
  completion: Parameters<WorkflowDeps['store']['completeWorkflowRun']>[3],
  value: JsonValue | undefined
): Record<string, string> {
  return completion?.asks === undefined || value === undefined ? {} : asksResultMetadata(value);
}

/**
 * The summary a run's `returns:` result gives in the field its workflow declares for one
 * (`returns.summary`), its secrets masked; null without one.
 */
export function declaredSummary(
  { result: declared }: RunTerminalContext['workflow'],
  result: JsonValue | undefined
): string | null {
  const field = declared?.summary;
  const value =
    field !== undefined && result !== null && typeof result === 'object' && !Array.isArray(result)
      ? result[field]
      : undefined;
  return typeof value === 'string' && value.trim() !== '' ? maskFailureText(value.trim()) : null;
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
 * run left an ask or a wait, observes the item, or is not a top-level run on an item. Either
 * carries the run's `declaredSummary`.
 *
 * `unread` are the trigger files that did not read and may bind this end (`RunEndedStarts`):
 * a start may be missing, so unless the run ends its item, it records a stop naming them
 * (`handOffIncomplete`) whatever its fate. The stop shows once nothing else moves the item,
 * like any stop: after its asks or waits close, or not at all once a step follows.
 */
export function itemCompletion(
  { workflow, workflowRun }: Pick<RunTerminalContext, 'workflow' | 'workflowRun'>,
  { outcome, asks, waits }: ReturnedResult,
  summary: string | null,
  unread: readonly TriggerFileReport[]
): ItemCompletion | undefined {
  if (workflowRun.parent_run_id !== null || workflowRun.item_id === null) return undefined;
  const fate = itemFate(workflow, outcome?.value, {
    asks: (asks?.length ?? 0) > 0,
    waits: (waits?.length ?? 0) > 0,
  });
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

/** The metadata of a completion: the stop it records, or else the summary its run declared. */
export function completionMetadata(
  item: ItemCompletion | undefined,
  summary: string | null
): Record<string, unknown> | undefined {
  if (item !== undefined && 'stop' in item) return item.stop;
  return summary === null ? undefined : returnedSummaryMetadata(summary);
}
