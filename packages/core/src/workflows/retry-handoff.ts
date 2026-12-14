/**
 * `archon trigger retry --ref stopped:<run-id>`: finish the hand-off a completed run's end
 * owes the trigger files that did not read when it completed, or when its asks settled
 * (`handOffIncomplete` on its stop). The hand-off never happened for those files, so the
 * retry does it now, with each file as it reads now: the run's end, or the asks it left once
 * they settled, evaluated by the evaluation the completion and the settlement use
 * (`runEndStarts`, `settledReceipts`), over those files only. A file that read then already
 * had its chance and is not read again. A binding added to a listed file since may start, as
 * the hand-off would today.
 *
 * Keyed per run and file: the store takes each file it hands on off the stop under the run's
 * row lock (`completeHandOff`), so a repeated or concurrent retry is a replay, and each
 * receipt keeps the delivery key the hand-off gives it (the run's id), so nothing it starts
 * can be written twice. What it writes goes through the one start path, as any hand-off's.
 */
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import {
  declaredOutcome,
  recordedOutcome,
  runEndedFacts,
} from '@archon/workflows/completed-outcome';
import { readCompletedRunResult } from '@archon/workflows/run-result';
import type { HandOffCompletion } from '@archon/workflows/resource-start-store';
import type { RunEnd } from '@archon/workflows/deps';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { readItemStopped } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowHost } from './host-store';
import { inItemProject, readSettledSet, settledReceipts } from './asks-settled';
import { readItemAnswers } from './item-answers';
import { rebuildReads } from './resource-start-host';
import { resolveRunWorkflow } from './resolve-run-workflow';
import { checkoutNow, hostEndedCheckout } from './retry-start';
import { runEndStarts, type RunEndedStartsDependencies } from './run-ended';
import {
  getTriggersPath,
  readOnBindings,
  type AsksSettledBinding,
  type OnBindings,
} from './trigger-files';

/**
 * What became of one file the stop listed. `handed_on`: its bindings were evaluated, with
 * the receipts written for it (none when it binds nothing of this run). `replay`: it was
 * already handed on, by another retry or by the settlement of the run's asks.
 * `still_unread`: it still does not read, why and its fix. `waits_for_asks`: an asks-settled
 * file whose asks are still open; their settlement hands the set on to it.
 */
export type HandOffFile =
  | { file: string; status: 'handed_on'; written: SourceReceiptAcceptance[] }
  | { file: string; status: 'replay' }
  | { file: string; status: 'still_unread'; reason: string; fix: string }
  | { file: string; status: 'waits_for_asks' };

export type RetryHandOffResult =
  | { kind: 'retried'; runId: string; files: HandOffFile[] }
  | { kind: 'unknown_ref' | 'not_incomplete'; message: string }
  /** The run's recorded workflow could not be read, so its end cannot be rebuilt. */
  | EndUnreadable
  /** No listed file could be handed on; nothing was written. */
  | { kind: 'not_handed_on'; message: string; files: HandOffFile[] };

type EndUnreadable = { kind: 'end_unreadable'; message: string };

type Host = Pick<WorkflowHost, 'deps' | 'records'>;

export async function retryHandOff(host: Host, runId: string): Promise<RetryHandOffResult> {
  const { store } = host.deps;
  const run = await store.getWorkflowRun(runId);
  if (!run) return { kind: 'unknown_ref', message: `No run has id '${runId}'.` };
  const listed =
    run.status === 'completed' && run.item_id !== null
      ? (readItemStopped(run.metadata)?.handOffIncomplete ?? [])
      : [];
  if (listed.length === 0)
    return {
      kind: 'not_incomplete',
      message: `Run ${runId}'s stop lists no trigger file that did not read: its hand-off is complete.`,
    };
  const read = await readOnBindings(getTriggersPath());
  const evaluate = handOffEvaluation(host, run, read);
  const files: HandOffFile[] = [];
  const handOn: HandOffCompletion['files'][number][] = [];
  for (const { file } of listed) {
    const evaluated = await evaluate(file);
    if ('refused' in evaluated) return evaluated.refused;
    if ('status' in evaluated) files.push(evaluated);
    else handOn.push({ file, ...evaluated });
  }
  if (handOn.length === 0)
    return {
      kind: 'not_handed_on',
      message: `No trigger file run ${runId}'s stop lists could be handed on: ${files.map(notHandedOn).join('; ')}.`,
      files,
    };
  const { handedOn, replayed } = await store.completeHandOff({ runId, files: handOn });
  files.push(
    ...handedOn.map(({ file, written }) => ({ file, status: 'handed_on' as const, written })),
    ...replayed.map(file => ({ file, status: 'replay' as const }))
  );
  return { kind: 'retried', runId, files };
}

function notHandedOn(file: HandOffFile): string {
  return file.status === 'still_unread'
    ? `${file.file} still does not read (${file.reason}); fix: ${file.fix}`
    : `${file.file} binds the asks the run left, which are still open, and their settlement reads it`;
}

type Evaluated =
  | Pick<HandOffCompletion['files'][number], 'receipts' | 'linked'>
  | Extract<HandOffFile, { status: 'still_unread' | 'waits_for_asks' }>
  | { refused: EndUnreadable };

/**
 * What one listed file hands on of `run`, as it reads now (`read`): a run-ended binding the
 * run's end, an asks-settled one the asks it left once they settled, and a file removed since,
 * or one that binds neither, nothing. The end is read at most once, and only when a file
 * needs it.
 */
function handOffEvaluation(
  host: Host,
  run: WorkflowRun,
  read: OnBindings
): (file: string) => Promise<Evaluated> {
  const { store } = host.deps;
  const reads = rebuildReads(host);
  const dependencies: RunEndedStartsDependencies = {
    triggersDirectory: getTriggersPath,
    getItem: id => store.getItem(id),
    projectKeyOf: reads.projectKeyOf,
    endedCheckout: hostEndedCheckout(host),
    readItemAnswers: id => readItemAnswers(store, id),
    now: () => reads.now,
  };
  let end: Promise<RunEnd | { refused: string }> | undefined;
  return async file => {
    const unread = read.unread.find(entry => entry.file === file);
    if (unread) return { file, status: 'still_unread', reason: unread.reason, fix: unread.fix };
    const binding = read.bindings.find(entry => entry.file === file);
    if (binding !== undefined && 'runEnded' in binding) {
      const ended = await (end ??= runEndOf(host, run));
      if ('refused' in ended)
        return {
          refused: {
            kind: 'end_unreadable',
            message: `Run ${run.id}'s end cannot be read again, so nothing was handed on: ${ended.refused}.`,
          },
        };
      return 'outcome' in ended
        ? runEndStarts([binding], ended, dependencies)
        : { receipts: [], linked: [] };
    }
    if (binding !== undefined && 'asksSettled' in binding)
      return settledStarts(host, run, binding, dependencies);
    return { receipts: [], linked: [] };
  };
}

/**
 * The end of `run` as its completion read it: the outcome it recorded in its declared form,
 * its result and inputs, read through the workflow it ran (`resolveRunWorkflow`), which
 * alone knows the inputs it declares. A run that recorded no outcome ends with none.
 */
async function runEndOf(host: Host, run: WorkflowRun): Promise<RunEnd | { refused: string }> {
  if (run.completed_outcome === null) return { run };
  const codebase = run.codebase_id
    ? await host.records.codebases.getCodebase(run.codebase_id)
    : null;
  if (!codebase) return { refused: `run ${run.id} is in no registered project` };
  const resolved = await resolveRunWorkflow(
    host.deps,
    run,
    codebase.default_cwd,
    CLI_WORKFLOW_SURFACE
  );
  if (!resolved.ok) return { refused: resolved.message };
  const declared = declaredOutcome(resolved.workflow);
  const outcome =
    declared === undefined ? undefined : recordedOutcome(declared.form, run.completed_outcome);
  if (outcome === undefined)
    return {
      refused: `workflow '${run.workflow_name}' no longer declares the outcome '${run.completed_outcome}' the run completed with`,
    };
  const result = readCompletedRunResult(run, await host.deps.store.listWorkflowEvents(run.id));
  return runEndedFacts(
    resolved.workflow,
    run,
    outcome,
    result.kind === 'result' ? result.value : undefined
  );
}

/**
 * What an asks-settled file starts on the asks `run` left: nothing while one is open, or when
 * the set closed without settling (replaced by a newer set); otherwise what the settlement
 * would have started. A binding that takes the asking run's checkout may find none recorded,
 * since the file did not read at completion, so it is read now (`checkoutNow`).
 */
async function settledStarts(
  host: Host,
  run: WorkflowRun,
  binding: AsksSettledBinding,
  dependencies: RunEndedStartsDependencies
): Promise<Evaluated> {
  const { store } = host.deps;
  const item = run.item_id === null ? null : await store.getItem(run.item_id);
  if (!item) throw new Error(`Run '${run.id}' names item '${run.item_id ?? ''}', which is missing`);
  const { rows, item: answers } = await readSettledSet(store, item.id, run.id);
  if (rows.some(row => row.closed === null))
    return { file: binding.file, status: 'waits_for_asks' };
  const settled = rows.every(row => row.closed?.as !== 'replaced');
  const candidates = await inItemProject([binding], item.projectKey, dependencies);
  if (rows.length === 0 || !settled || candidates.length === 0) return { receipts: [], linked: [] };
  if (binding.asksSettled.checkout !== undefined) await checkoutNow(host, binding, run.id);
  const asking = await store.getWorkflowRun(run.id);
  const receipts = settledReceipts(candidates, item.key, dependencies.now?.() ?? new Date())(
    rows,
    asking === null ? null : { metadata: asking.metadata },
    answers
  );
  return { receipts, linked: [] };
}
