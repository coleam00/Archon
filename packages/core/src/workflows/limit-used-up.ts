/**
 * Limit-used-up bindings: a trigger file in `ARCHON_HOME/triggers/` with `on.limitUsedUp`
 * starts its binding on the same item when a start under the named limit is refused at
 * `left === 0`. The receipts built here are written in the same transaction that refuses the
 * start (`completeStartBindingPreparation`), so a refusal creates the next stage's start
 * atomically and at most once.
 */
import type { ItemAnswers } from '@archon/workflows/item-answers';
import { readsItemAnswers, readsRunInput } from '@archon/workflows/schemas/binding-input-source';
import {
  LIMIT_USED_UP_SOURCE_ACTOR,
  startCause,
  type EndedCheckout,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import { readLimitUsedUpBindings } from './trigger-files';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import { readCompletedRunResult } from '@archon/workflows/run-result';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowEventRow } from '@archon/workflows/store';
import type { RunInputs } from './declared-inputs';
import {
  bindingProjectKey,
  bindingReceipt,
  mappedInputs,
  type RunEndedStartsDependencies,
} from './run-ended';
import { readLimitUsedUpBindings } from './trigger-files';

export interface LimitUsedUpStartsDependencies extends RunEndedStartsDependencies {
  getStartReceipt: (id: string) => Promise<StartReceiptInspection | null>;
  getWorkflowRun: (id: string) => Promise<WorkflowRun | null>;
  listWorkflowEvents: (runId: string) => Promise<WorkflowEventRow[]>;
  getItemByKey?: (projectKey: string, key: string) => Promise<{ id: string } | null>;
  runInputsOf: (runId: string) => Promise<RunInputs>;
}

/** Build the `limitUsedUp` start receipts for a start refused at `limit` on `item`. */
export function createLimitUsedUpStarts(
  dependencies: LimitUsedUpStartsDependencies
): (input: { receiptId: string; bindingId: string }) => Promise<SourceReceiptAcceptance[]> {
  return async ({ receiptId, bindingId }) => {
    const receipt = await dependencies.getStartReceipt(receiptId);
    const refusedBinding = receipt?.bindings.find(entry => entry.bindingId === bindingId);
    const limitName = refusedBinding?.intent?.limit?.name;
    if (limitName === undefined) return [];
    const itemKey = refusedBinding?.intent?.itemKey ?? receipt?.itemKey;
    if (!itemKey) return [];

    const files = await readLimitUsedUpBindings(dependencies.triggersDirectory());
    const matching = files.bindings.filter(candidate => candidate.trigger.limit === limitName);
    if (matching.length === 0) return [];

    const cause = receipt ? startCause(receipt) : null;
    const causingRunId =
      cause !== null && 'runId' in cause && cause.runId !== null ? cause.runId : null;
    const causingRun = causingRunId ? await dependencies.getWorkflowRun(causingRunId) : null;

    const needsCheckout = matching.some(entry => entry.trigger.checkout === 'ended-run');
    const needsRunInputs = matching.some(entry =>
      Object.values(entry.trigger.inputs ?? {}).some(readsRunInput)
    );
    const needsAnswers = matching.some(entry =>
      Object.values(entry.trigger.inputs ?? {}).some(readsItemAnswers)
    );

    const checkout: EndedCheckout =
      needsCheckout && causingRun
        ? await dependencies.endedCheckout(causingRun)
        : { refused: 'no ended run to take a checkout from' };
    const runInputs: RunInputs =
      needsRunInputs && causingRunId
        ? await dependencies.runInputsOf(causingRunId)
        : { unreadable: 'no ended run to read inputs from' };
    const itemId =
      needsAnswers && refusedBinding?.intent
        ? (
            await dependencies
              .projectKeyOf(refusedBinding.intent.launch.cwd)
              .then(async key =>
                key === null ? null : ((await dependencies.getItemByKey?.(key, itemKey)) ?? null)
              )
          )?.id
        : undefined;
    const answers: ItemAnswers | undefined =
      needsAnswers && itemId !== undefined ? await dependencies.readItemAnswers(itemId) : undefined;
    const resultRead = causingRun
      ? readCompletedRunResult(causingRun, await dependencies.listWorkflowEvents(causingRun.id))
      : undefined;
    const result = resultRead?.kind === 'result' ? resultRead.value : undefined;

    const deliveryId = `limit-used-up:${limitName}:${receiptId}:${bindingId}`;
    const sourceActor = {
      source: LIMIT_USED_UP_SOURCE_ACTOR,
      id: causingRunId ?? '',
      display: limitName,
    };
    const now = dependencies.now?.() ?? new Date();
    const receipts: SourceReceiptAcceptance[] = [];

    for (const candidate of matching) {
      const targetProject = await bindingProjectKey(candidate, dependencies);
      if (refusedBinding?.intent) {
        const refusedProject = await dependencies.projectKeyOf(refusedBinding.intent.launch.cwd);
        if (refusedProject !== null && targetProject !== null && refusedProject !== targetProject) {
          continue;
        }
      }
      const mapped = mappedInputs(candidate.trigger.inputs, {
        runInputs,
        result,
        itemKey,
        ...(answers === undefined ? {} : { itemAnswers: answers }),
      });
      receipts.push(
        bindingReceipt(
          candidate,
          { deliveryId, sourceActor, itemKey },
          mapped,
          candidate.trigger.checkout === undefined ? undefined : checkout,
          now
        )
      );
    }
    return receipts;
  };
}
