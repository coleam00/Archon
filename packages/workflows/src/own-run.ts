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
 *   admission among them, still reads the run's own status until then. A parent records its end
 *   after its sub-runs' (`endRequestedSubruns`).
 */
import { createLogger } from '@archon/paths';
import type { WorkflowDeps } from './deps';
import { readRunEndUsage } from './run-end-usage';
import { holdUnconfirmed } from './run-hold';
import { noExecutorCanWrite, releaseEndedRun } from './run-scratch';
import {
  inheritedStopRequest,
  readRunStopRequest,
  type RunStopRequest,
} from './schemas/run-stop-request';
import { isTerminalRunStatus, type WorkflowRun } from './schemas/workflow-run';
import { executionClaim, type IWorkflowStore } from './store';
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

/** What ending a sub-run takes: its record, and the release of what it used. */
export type SubrunEndDeps = Pick<WorkflowDeps, 'store' | 'releaseRunResources'>;

/** How often an executor that was asked to stop looks whether its sub-runs have ended. */
const SUBRUN_END_POLL_MS = 250;

/** Every run under `runId`, deepest last. */
async function descendantIds(store: IWorkflowStore, runId: string): Promise<string[]> {
  const ids = new Set([runId]);
  // Grows while it is walked.
  for (const id of ids) for (const child of await store.findChildRuns(id)) ids.add(child.id);
  ids.delete(runId);
  return [...ids];
}

/**
 * Record `child`, which was asked to stop and which no process executes, as cancelled and release
 * what it used. False when the write lost: the child ended, or a resume claimed it since it was read.
 */
export async function cancelStoppedSubrun(
  deps: SubrunEndDeps,
  child: WorkflowRun
): Promise<boolean> {
  const { store } = deps;
  const usage = (await readRunEndUsage(store, [child.id])).get(child.id);
  const { cancelled } = await store.cancelWorkflowRun(
    child.id,
    { cancel_reason: 'operator' },
    { usage, expectedExecutionClaim: executionClaim(child.metadata) }
  );
  if (cancelled) await releaseEndedRun(deps, child.id);
  return cancelled;
}

/**
 * Whether sub-run `id` has ended, or no process executes it and this call recorded its end, and
 * so released what it used. A pending one may start meanwhile, and a resume may claim one before
 * its end is recorded, so each reads as unended until the next look.
 */
async function endRequestedSubrun(
  deps: SubrunEndDeps,
  id: string,
  asked: RunStopRequest | undefined
): Promise<boolean> {
  const { store } = deps;
  const child = await store.getWorkflowRun(id);
  if (!child || isTerminalRunStatus(child.status)) return true;
  if (!asked && readRunStopRequest(child.metadata) === undefined) return false;
  if (child.status === 'pending') {
    await store.cancelWorkflowRun(id, { cancel_reason: 'operator' }, { pendingOnly: true });
    return false;
  }
  return noExecutorCanWrite(child) && cancelStoppedSubrun(deps, child);
}

/**
 * End the sub-runs under `runId` that were asked to stop, before this execution goes on from
 * them. One that paused and left the process has no executor to record its end, so this one does;
 * whether one is left is asked of the process (`noExecutorCanWrite`).
 *
 * With `asked`, the run itself was asked to stop: every unfinished sub-run gets that request, and
 * this waits until each has ended. A sub-run works on the slots its parent was admitted to, so
 * the parent's end must not free them while a process still runs the sub-run. An operator can
 * always end the wait by abandoning the sub-run.
 */
async function endRequestedSubruns(
  deps: SubrunEndDeps,
  runId: string,
  asked: RunStopRequest | undefined
): Promise<void> {
  for (const id of (await descendantIds(deps.store, runId)).reverse())
    while (!(await endRequestedSubrun(deps, id, asked)) && asked) {
      await deps.store.requestRunStop(id, inheritedStopRequest(asked));
      await new Promise(resolve => setTimeout(resolve, SUBRUN_END_POLL_MS));
    }
}

export interface OwnRun {
  deps: WorkflowDeps;
  /** The run this execution owns, once admission names it; a write before then started no node. */
  own(runId: string): void;
  /**
   * When the execution ends, whoever wrote the run's status: record a stop that was
   * requested, unless the execution `handedOff` the run
   * to a successor (that successor's to stop), then end the run's trees for an end no terminal write of this execution made (a
   * pause, or a status another writer set). A stop that cannot be recorded leaves the run
   * running with its request, and a hold that cannot be written leaves it unfenced, so each is
   * logged as an error for the operator; the execution's own outcome stands.
   */
  exit(handedOff: boolean): Promise<void>;
  /**
   * Record `cancelled` for a stop that was requested of this run, once its nodes have unwound and
   * its sub-runs have ended, and for one requested of a sub-run that no process executes.
   */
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
    const requested = run ? readRunStopRequest(run.metadata) : undefined;
    // Only a stop of this run depends on it: otherwise the sub-run keeps its request, as visible.
    await endRequestedSubruns(callerDeps, owned, requested).catch((err: unknown) => {
      if (requested) throw err;
      getLog().warn({ workflowRunId: owned, err }, 'executor.subrun_stop_unrecorded');
    });
    // A pause that won the race with the request is stopped too.
    if (!run || !requested || isTerminalRunStatus(run.status)) return;
    // Its nodes have unwound. The total it stored lacks the spend of sub-runs that paused under it.
    const usage = (await readRunEndUsage(store, [owned])).get(owned);
    await deps.store.cancelWorkflowRun(owned, { cancel_reason: 'operator' }, { usage });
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
        if (!handedOff) await recordRequestedStop();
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
