/**
 * Run-failed bindings: a trigger file in `ARCHON_HOME/triggers/` with `on.runFailed` starts
 * its binding when a top-level run of the named workflow fails on an item, on that item. The
 * receipts built here are written by the write that fails the run, so a start exists exactly
 * when the failure does, and then go through the one start path, as a run-ended start does.
 * Each failure of a run is its own delivery, so a run resumed and failed again starts the
 * binding again, while a replayed write never starts it twice.
 */
import type { RunFailedFacts } from '@archon/workflows/deps';
import {
  RUN_FAILED_SOURCE_ACTOR,
  type EndedCheckout,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import type { WorkflowItem, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import { runPackKey } from '@archon/workflows/run-pack';
import { readsItemAnswers, readsRunInput } from '@archon/workflows/schemas/binding-input-source';
import { readItemAnswers } from './item-answers';
import {
  bindingProjectKey,
  bindingReceipt,
  mappedInputs,
  rebuiltStart,
  type RebuiltStart,
  type RunEndedStartsDependencies,
} from './run-ended';
import { recordedRunInputs, type RebuildReads } from './rebuild-reads';
import { followsWorkflow, readRunFailedBindings, type RunFailedBinding } from './trigger-files';

/** The delivery a failure is: the run and which of its failures, so each failure starts once. */
export function runFailedDelivery(runId: string, failure: number): string {
  return `${runId}:failed:${String(failure)}`;
}

/**
 * The starts the failure of `failed` causes. Only a top-level run on an item causes starts. A
 * binding matches when it follows the run's workflow (`followsWorkflow`) and launches in the
 * item's project.
 */
export function createRunFailedStarts(
  dependencies: Omit<RunEndedStartsDependencies, 'now'> & { now?: () => Date }
): (failed: RunFailedFacts) => Promise<readonly SourceReceiptAcceptance[]> {
  return async failed => {
    const { run } = failed;
    if (!run.item_id || run.parent_run_id !== null) return [];
    const ran = { workflowName: run.workflow_name, pack: runPackKey(run) };
    // A file that does not read starts nothing: the failure is listed as `run_failed`, and
    // `trigger check` and attention report the file.
    const candidates = (
      await readRunFailedBindings(dependencies.triggersDirectory())
    ).bindings.filter(candidate => followsWorkflow(candidate, ran));
    if (candidates.length === 0) return [];
    const item = await dependencies.getItem(run.item_id);
    if (!item) throw new Error(`Run '${run.id}' names item '${run.item_id}', which is missing`);
    const now = dependencies.now?.() ?? new Date();
    let checkout: Promise<EndedCheckout> | undefined;
    const receipts: SourceReceiptAcceptance[] = [];
    for (const candidate of candidates) {
      if ((await bindingProjectKey(candidate, dependencies)) !== item.projectKey) continue;
      const { inputs } = candidate.trigger;
      const mapped = mappedInputs(inputs, {
        runInputs: failed,
        result: undefined,
        itemKey: item.key,
        ...(Object.values(inputs ?? {}).some(readsItemAnswers)
          ? { itemAnswers: await dependencies.readItemAnswers(item.id) }
          : {}),
      });
      receipts.push(
        bindingReceipt(
          candidate,
          {
            deliveryId: runFailedDelivery(run.id, failed.failure),
            sourceActor: { source: RUN_FAILED_SOURCE_ACTOR, id: run.id },
            itemKey: item.key,
          },
          mapped,
          candidate.trigger.checkout === undefined
            ? undefined
            : await (checkout ??= dependencies.endedCheckout(run)),
          now
        )
      );
    }
    return receipts;
  };
}

/**
 * A waiting run-failed start rebuilt from `file`, reading the failed run as the failing write
 * read it, or refused when the run is gone or the file no longer binds its failure on its item.
 */
export async function rebuildRunFailedStart(
  file: RunFailedBinding,
  receipt: Pick<StartReceiptInspection, 'sourceActor' | 'itemKey'>,
  stored: ResourceStartBindingIntent,
  reads: RebuildReads
): Promise<RebuiltStart> {
  const runId = receipt.sourceActor?.id ?? '';
  const run: WorkflowRun | null = await reads.store.getWorkflowRun(runId);
  const item: WorkflowItem | null = run?.item_id ? await reads.store.getItem(run.item_id) : null;
  if (
    !run ||
    !item ||
    item.key !== receipt.itemKey ||
    !followsWorkflow(file, { workflowName: run.workflow_name, pack: runPackKey(run) }) ||
    (await bindingProjectKey(file, reads)) !== item.projectKey
  )
    return {
      refused: {
        reason: 'launch_preparation_failed',
        detail: `${file.file} no longer binds the failure of run '${runId}' on item '${receipt.itemKey}'`,
      },
    };
  const { inputs } = file.trigger;
  const sources = Object.values(inputs ?? {});
  const mapped = mappedInputs(inputs, {
    ...(sources.some(readsRunInput) ? { runInputs: await recordedRunInputs(run, reads) } : {}),
    result: undefined,
    itemKey: item.key,
    ...(sources.some(readsItemAnswers)
      ? { itemAnswers: await readItemAnswers(reads.store, item.id) }
      : {}),
  });
  return rebuiltStart(file, receipt, mapped, stored, reads.now);
}
