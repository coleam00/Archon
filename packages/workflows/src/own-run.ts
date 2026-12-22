/**
 * The executor's deps for the run one execution owns, wrapped around the caller's:
 *
 * - The end of the execution ends what the run's host nodes left running in this process
 *   (`endRunProcessTrees`). What cannot be confirmed gone is fenced by a run hold
 *   (`setRunHold`) before the run's own terminal write commits, so no admission ever sees the
 *   run ended and unheld while its commands may still write its checkout. The hold stays until
 *   an operator who stopped them withdraws it.
 * - An operator's cancel of the run, or of a run above it, records a stop request on it
 *   (`runStopRequest`) and nothing more. The executor's own reads of its run's status see it as `cancelled`, so
 *   every check that stops for a cancelled run stops for it, and the executor records
 *   `cancelled` once its nodes have unwound (`recordRequestedStop`). Every other reader,
 *   admission among them, still reads the run's own status until then. A sub-run that paused
 *   and left the process has no executor to do so, so its parent's does (`endIdleSubruns`).
 */
import { createLogger } from '@archon/paths';
import type { WorkflowDeps } from './deps';
import { holdUnconfirmed } from './run-hold';
import { noExecutorCanWrite } from './run-scratch';
import { readRunStopRequest } from './schemas/run-stop-request';
import { isTerminalRunStatus } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { overriding } from './store-overrides';
import { endRunProcessTrees } from './subprocess';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor');
  return cachedLog;
}

async function holdRun(
  store: IWorkflowStore,
  runId: string,
  unconfirmed: readonly string[]
): Promise<void> {
  const run = await store.getWorkflowRun(runId);
  await holdUnconfirmed(store, run ?? { id: runId, working_path: null }, unconfirmed);
}

/**
 * Record `cancelled` for each sub-run under a run asked to stop that carries the request too and
 * has no executor left to honour it: it paused, and its process went on with the parent. Whether
 * one is left is asked of the process (`noExecutorCanWrite`), so a sub-run another process
 * executes is left to that process.
 */
async function endIdleSubruns(store: IWorkflowStore, runId: string): Promise<void> {
  const run = await store.getWorkflowRun(runId);
  if (!run || readRunStopRequest(run.metadata) === undefined) return;
  const ids = new Set([runId]);
  for (const id of ids)
    for (const child of await store.findChildRuns(id)) {
      if (ids.has(child.id)) continue;
      ids.add(child.id);
      if (
        readRunStopRequest(child.metadata) !== undefined &&
        !isTerminalRunStatus(child.status) &&
        noExecutorCanWrite(child)
      )
        await store.cancelWorkflowRun(child.id, { cancel_reason: 'operator' });
    }
}

export interface OwnRun {
  deps: WorkflowDeps;
  /** The run this execution owns, once admission names it; a write before then started no node. */
  own(runId: string): void;
  /**
   * When the execution ends, whoever wrote the run's status: record a stop that was
   * requested, on this run and on its idle sub-runs, unless the execution `handedOff` the run
   * to a successor (that successor's to stop), then end the run's trees for an end no terminal write of this execution made (a
   * pause, or a status another writer set). A stop that cannot be recorded leaves the run
   * running with its request, and a hold that cannot be written leaves it unfenced, so each is
   * logged as an error for the operator; the execution's own outcome stands.
   */
  exit(handedOff: boolean): Promise<void>;
  /** Record `cancelled` for a stop that was requested, once the run's nodes have unwound. */
  recordRequestedStop(): Promise<void>;
}

/**
 * Wrap `callerDeps` for one execution. Each terminal write of the run's own row ends its trees
 * first and holds it for what is left (`holdRun`). A child run's writes and reads pass straight through: its own
 * execution owns it.
 */
export function withOwnRun(callerDeps: WorkflowDeps): OwnRun {
  let owned: string | undefined;
  const { store } = callerDeps;
  const ending = async (id: string): Promise<void> => {
    if (id === owned) await holdRun(store, id, await endRunProcessTrees(id));
  };
  const overrides: Pick<
    IWorkflowStore,
    'completeWorkflowRun' | 'failWorkflowRun' | 'cancelWorkflowRun' | 'getWorkflowRunStatus'
  > = {
    completeWorkflowRun: async (...args) => {
      await ending(args[0]);
      return store.completeWorkflowRun(...args);
    },
    failWorkflowRun: async (...args) => {
      await ending(args[0]);
      return store.failWorkflowRun(...args);
    },
    cancelWorkflowRun: async (...args) => {
      await ending(args[0]);
      return store.cancelWorkflowRun(...args);
    },
    getWorkflowRunStatus: async id => {
      const status = await store.getWorkflowRunStatus(id);
      // This process executes the run, so a paused row (a gate beside a node that still runs)
      // can carry a request too.
      if (id !== owned || (status !== 'running' && status !== 'paused')) return status;
      const run = await store.getWorkflowRun(id);
      return run && readRunStopRequest(run.metadata) !== undefined ? 'cancelled' : status;
    },
  };
  const deps: WorkflowDeps = { ...callerDeps, store: overriding(store, overrides) };
  const recordRequestedStop = async (): Promise<void> => {
    if (owned === undefined) return;
    const run = await store.getWorkflowRun(owned);
    const requested = run && readRunStopRequest(run.metadata);
    // A pause that won the race with the request is stopped too.
    if (!requested || isTerminalRunStatus(run.status)) return;
    await deps.store.cancelWorkflowRun(owned, { cancel_reason: 'operator' });
  };
  return {
    deps,
    own: runId => {
      owned = runId;
    },
    recordRequestedStop,
    exit: async handedOff => {
      if (owned === undefined) return;
      const workflowRunId = owned;
      try {
        if (!handedOff) {
          await recordRequestedStop();
          await endIdleSubruns(store, workflowRunId);
        }
      } catch (err) {
        getLog().error(
          {
            workflowRunId,
            err,
            recovery:
              'The run stays running with its stop request. Once its process is gone, abandon ' +
              'it (archon workflow abandon --run <run-id>).',
          },
          'executor.requested_stop_unrecorded'
        );
      }
      try {
        // The run may only be paused, so a held sub-run is no reason to hold it yet.
        const unconfirmed = await endRunProcessTrees(workflowRunId);
        if (unconfirmed.length > 0) await holdRun(store, workflowRunId, unconfirmed);
      } catch (err) {
        getLog().error(
          {
            workflowRunId,
            err,
            recovery:
              "The run's host commands were not confirmed stopped and its hold was not " +
              "recorded. Stop the processes in the run's checkout before another run uses it.",
          },
          'executor.run_hold_failed'
        );
      }
    },
  };
}
