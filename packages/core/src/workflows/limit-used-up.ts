/**
 * Limit-used-up bindings: a trigger file in `ARCHON_HOME/triggers/` with `on.limitUsedUp`
 * starts its binding on the same item when a start under the named limit is refused at
 * `left === 0`. The receipts built here are written in the same transaction that refuses the
 * start (`completeStartBindingPreparation`), so a refusal creates the next stage's start
 * atomically and at most once.
 */
import type { ItemAnswers } from './item-answers';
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
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import { recordedRunInputs, type RebuildReads } from './rebuild-reads';
import {
  bindingProjectKey,
  bindingReceipt,
  mappedInputs,
  rebuiltStart,
  type RebuiltStart,
  type RunEndedStartsDependencies,
} from './run-ended';
import type { RunInputs } from './declared-inputs';
import { readItemAnswers } from './item-answers';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { LimitUsedUpBinding } from './trigger-files';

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
      id: causingRunId ?? 'no-run',
      display: limitName,
    };
    const now = dependencies.now?.() ?? new Date();
    const receipts: SourceReceiptAcceptance[] = [];

    for (const candidate of matching) {
      const targetProject = await bindingProjectKey(candidate, dependencies);
      if (refusedBinding?.intent) {
        const refusedProject = await dependencies.projectKeyOf(refusedBinding.intent.launch.cwd);
        if (refusedProject === null || targetProject === null || refusedProject !== targetProject) {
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

/** Rebuild a waiting `limitUsedUp` start from the current trigger file. */
export async function rebuildLimitUsedUpStart(
  file: LimitUsedUpBinding,
  receipt: Pick<StartReceiptInspection, 'sourceActor' | 'itemKey'>,
  stored: ResourceStartBindingIntent,
  reads: RebuildReads
): Promise<RebuiltStart> {
  const limitName = receipt.sourceActor?.display ?? '';
  if (file.trigger.limit !== limitName) {
    return {
      refused: {
        reason: 'launch_preparation_failed',
        detail: `${file.file} no longer watches limit '${limitName}'`,
      },
    };
  }
  const actorId = receipt.sourceActor?.id;
  const runId = actorId !== undefined && actorId !== '' && actorId !== 'no-run' ? actorId : null;
  const targetProject = await bindingProjectKey(file, reads);
  let run: WorkflowRun | null = null;
  let item: Awaited<ReturnType<RebuildReads['store']['getItem']>> = null;
  if (runId !== null) {
    run = await reads.store.getWorkflowRun(runId);
    item = run?.item_id ? await reads.store.getItem(run.item_id) : null;
    if (!run || !item || item.key !== receipt.itemKey || targetProject !== item.projectKey) {
      return {
        refused: {
          reason: 'launch_preparation_failed',
          detail: `${file.file} no longer binds limit '${limitName}' for run '${runId}' on item '${receipt.itemKey}'`,
        },
      };
    }
  }
  const { inputs } = file.trigger;
  const sources = Object.values(inputs ?? {});
  const runInputs: RunInputs | undefined = sources.some(readsRunInput)
    ? run
      ? await recordedRunInputs(run, reads)
      : { unreadable: 'no ended run to read inputs from' }
    : undefined;
  const resultRead = run
    ? readCompletedRunResult(run, await reads.store.listWorkflowEvents(run.id))
    : undefined;
  const result = resultRead?.kind === 'result' ? resultRead.value : undefined;
  const itemAnswers =
    sources.some(readsItemAnswers) && item
      ? await readItemAnswers(reads.store, item.id)
      : undefined;
  const mapped = mappedInputs(inputs, {
    ...(runInputs === undefined ? {} : { runInputs }),
    result,
    itemKey: receipt.itemKey ?? undefined,
    ...(itemAnswers === undefined ? {} : { itemAnswers }),
  });
  return rebuiltStart(file, receipt, mapped, stored, reads.now);
}
