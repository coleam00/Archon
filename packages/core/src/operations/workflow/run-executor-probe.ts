import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { runExecutor, type RunExecutor } from '@archon/workflows/run-attention-resolution';
import { isTerminalRunStatus } from '@archon/workflows/schemas/run-status';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { unprovenOwnerAdvice } from '../../services/run-owner-endpoint';
import type { OperationContext } from './context';

/** A pending run is withdrawn before it starts; a running run has live work to stop. */
export function isCancellableRun(run: Pick<WorkflowRun, 'status'>): boolean {
  return run.status === 'pending' || run.status === 'running';
}

/**
 * Whether the process that executes a run answers on this host. `answers` and `unproven`
 * name the run whose endpoint was asked; `unproven` is a listener that could not be asked,
 * which never counts as gone. `recordedOwners` are the records of the executors searched
 * (`RunExecutor.recordedOwners`), the run's own first, either way.
 */
export type ExecutorProbe =
  | { kind: 'absent'; recordedOwners: RunExecutor['recordedOwners'] }
  | {
      kind: 'answers' | 'unproven';
      endpointRunId: string;
      recordedOwners: RunExecutor['recordedOwners'];
    };

/**
 * Ask every endpoint that `runExecutor` says may answer for `run`'s executor, in its order,
 * and report the first that does not prove absence. `except` skips one run's endpoint, for a
 * caller that governs that endpoint another way. Resume, cancel, pause and abandon all judge
 * a live owner through this, so none keeps its own idea of which endpoints count.
 */
export async function probeRunExecutor(
  ctx: Pick<OperationContext, 'store' | 'probeRunOwner'>,
  run: WorkflowRun,
  options?: { except?: string }
): Promise<ExecutorProbe> {
  const { recordedOwners, endpointRunIds } = await runExecutor(ctx.store, run);
  for await (const endpointRunId of endpointRunIds()) {
    if (endpointRunId === options?.except) continue;
    const kind = await ctx.probeRunOwner(endpointRunId);
    if (kind !== 'absent') return { kind, endpointRunId, recordedOwners };
  }
  return { kind: 'absent', recordedOwners };
}

/**
 * Why cancel or abandon left `runId` unchanged when its executor's endpoint, at
 * `endpointRunId`, could not be asked (`unproven`): a listener that does not answer is never
 * read as gone.
 */
export function unprovenExecutorRefusal(runId: string, endpointRunId: string): string {
  return (
    `Run ${runId} is executed by the process listening at run ${endpointRunId}, ` +
    `which could not be asked, so it may still be running. The run was not changed. ` +
    unprovenOwnerAdvice(endpointRunId)
  );
}

/**
 * Why abandon or `/reset` left `run` unchanged while its executor answers or cannot be asked,
 * with what ends the run, or when abandon will take it.
 */
export function executorRefusal(
  run: WorkflowRun,
  executor: Exclude<ExecutorProbe, { kind: 'absent' }>
): string {
  const at = executor.endpointRunId;
  if (executor.kind === 'unproven') return unprovenExecutorRefusal(run.id, at);
  if (isTerminalRunStatus(run.status))
    return (
      `Run ${run.id} has finished (${run.status}), but the process that answers on this host at run ${at} ` +
      (run.parent_run_id
        ? `may still continue its parent run ${run.parent_run_id} from this sub-run's outcome. `
        : 'still holds it. ') +
      `Run ${run.id} was not changed. Abandon it once that process ` +
      (run.parent_run_id ? `no longer executes run ${run.parent_run_id} and ` : '') +
      `no longer answers at run ${at}; it need not exit.`
    );
  const [recorded] = executor.recordedOwners;
  const ownerName = recorded
    ? `host ${recorded.host}, pid ${String(recorded.pid)}`
    : 'no recorded owner';
  return (
    `Run ${run.id} is still executed by the process (${ownerName}) that answers on this host at run ${at}, ` +
    `and only that process can end it: it is a server or a foreground run, or it executes other runs too. ` +
    `Run ${run.id} was not changed. ` +
    (run.status === 'pending'
      ? 'It is about to start: try again once it is running.'
      : `Cancel it with runCancel (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'cancel', run.id)}\`). That process then stops it and records it cancelled.`)
  );
}
