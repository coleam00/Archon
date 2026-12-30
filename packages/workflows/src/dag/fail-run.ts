/**
 * The engine's terminal failure write, and the starts a failure causes (run-failed bindings),
 * which commit with it.
 */
import type { WorkflowDeps } from '../deps';
import type { ResolvedWorkflow, WorkflowRun } from '../schemas';
import type { RunExitReason } from '../schemas/run-terminal-reason';
import type { ChangeSize } from '../schemas/change-size';
import type { SourceReceiptAcceptance } from '../schemas/resource-start';
import { getWorkflowEventEmitter } from '../event-emitter';
import { requireTerminalStatusWrite } from '../terminal-status-write';
import { resolveRunInputs } from './references';
import { getLog } from './log';

/**
 * The engine's terminal failure write: it publishes `workflow_failed` only when this call
 * committed the failure; a run another writer finished first keeps that writer's outcome.
 * `ownClaim` fails only under the pass's own claim, also a row its own wait or gate paused.
 * `failedWorkflow`, given for a run whose nodes ran, lets its failure start the run-failed
 * bindings that name it; a run whose outcome is unknown passes none, since what it did must
 * be checked before anything acts on it.
 * `failMsg` is what the event says, and chat surfaces publish that text. `recordedError`, when
 * given, is what the run records instead: its operator and a parent run read it.
 */
export async function failRun(
  deps: WorkflowDeps,
  workflowRun: WorkflowRun,
  workflowName: string,
  failMsg: string,
  exitReason: RunExitReason,
  site: string,
  {
    changeSize,
    ownClaim,
    failedWorkflow,
    recordedError = failMsg,
  }: {
    changeSize?: ChangeSize | null;
    ownClaim?: string | null;
    failedWorkflow?: Pick<ResolvedWorkflow, 'inputs' | 'pack'>;
    recordedError?: string;
  } = {}
): Promise<void> {
  const emitter = getWorkflowEventEmitter();
  try {
    const causes =
      failedWorkflow === undefined
        ? { startReceipts: [], error: recordedError }
        : await failureStarts(deps, workflowRun, failedWorkflow, recordedError);
    const { failed, failureKind } = await requireTerminalStatusWrite(
      deps.store.failWorkflowRun(workflowRun.id, causes.error, {
        exitReason,
        ...(changeSize && { changeSize }),
        ...(ownClaim !== undefined && { expectedExecutionClaim: ownClaim, pausedUnderClaim: true }),
        ...(causes.startReceipts.length > 0 && { startReceipts: causes.startReceipts }),
      }),
      { workflowRunId: workflowRun.id, site }
    );
    if (failed) {
      emitter.emit({
        type: 'workflow_failed',
        runId: workflowRun.id,
        workflowName,
        error: failMsg,
        ...(failureKind !== undefined ? { failureKind } : {}),
      });
    }
  } finally {
    emitter.unregisterRun(workflowRun.id);
  }
}

/**
 * The starts this failure causes, and the error the run records. A binding that cannot be
 * read never holds the failure back: the run fails without starts, and its error says why no
 * stage started.
 */
async function failureStarts(
  deps: WorkflowDeps,
  run: WorkflowRun,
  workflow: Pick<ResolvedWorkflow, 'inputs' | 'pack'>,
  recordedError: string
): Promise<{ startReceipts: readonly SourceReceiptAcceptance[]; error: string }> {
  if (!deps.runFailedStarts || run.item_id === null || run.parent_run_id !== null)
    return { startReceipts: [], error: recordedError };
  try {
    const failures = (await deps.store.listWorkflowEvents(run.id)).filter(
      event => event.event_type === 'workflow_failed'
    ).length;
    const startReceipts = await deps.runFailedStarts({
      run,
      declaredInputs: [
        ...Object.keys(workflow.inputs ?? {}),
        ...Object.keys(workflow.pack?.settings ?? {}),
      ],
      inputs: resolveRunInputs(run) ?? {},
      failure: failures + 1,
    });
    return { startReceipts, error: recordedError };
  } catch (error) {
    const reason = (error as Error).message;
    getLog().error({ err: error as Error, workflowRunId: run.id }, 'dag.run_failed_starts_failed');
    return {
      startReceipts: [],
      error: `${recordedError}\n\nIts run-failed bindings started nothing: ${reason}`,
    };
  }
}
