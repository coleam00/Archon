/**
 * The executor's deps for the run one execution owns, wrapped around the caller's:
 *
 * - The end of the execution ends what the run's host nodes left running in this process
 *   (`endRunProcessTrees`). What cannot be confirmed gone is fenced by a run hold
 *   (`setRunHold`) before the run's own terminal write commits, so no admission ever sees the
 *   run ended and unheld while its commands may still write its checkout. The hold stays until
 *   an operator who stopped them withdraws it.
 * - An operator's cancel is a stop request on the running run (`runStopRequest`). The
 *   executor's own reads of its run's status see it as `cancelled`, so every check that stops
 *   for a cancelled run stops for it, and the executor records `cancelled` once its nodes have
 *   unwound (`recordRequestedStop`). Every other reader, admission among them, still reads
 *   the run `running` until then.
 */
import { createLogger } from '@archon/paths';
import type { WorkflowDeps } from './deps';
import { runHoldReason } from './schemas/hold';
import { readRunStopRequest } from './schemas/run-stop-request';
import { isTerminalRunStatus } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { endRunProcessTrees } from './subprocess';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor');
  return cachedLog;
}

/** End the run's trees here and, when any is not confirmed gone, hold the run. */
async function endRunHere(store: IWorkflowStore, runId: string): Promise<void> {
  const unconfirmed = await endRunProcessTrees(runId);
  if (unconfirmed.length === 0) return;
  const run = await store.getWorkflowRun(runId);
  await store.setRunHold(runId, runHoldReason(runId, run?.working_path ?? null, unconfirmed));
}

/**
 * `store` with `overrides` in place of those methods. Every other member is read from the
 * store itself and every other method runs with the store as `this`, so a store whose methods
 * live on its prototype, or keep state on the instance, behaves as it did unwrapped.
 */
function overriding(store: IWorkflowStore, overrides: Partial<IWorkflowStore>): IWorkflowStore {
  return new Proxy(store, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) return Reflect.get(overrides, property);
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export interface OwnRun {
  deps: WorkflowDeps;
  /** The run this execution owns, once admission names it; a write before then started no node. */
  own(runId: string): void;
  /**
   * When the execution ends, whoever wrote the run's status: record a stop an operator
   * requested, unless the execution `handedOff` the run to a successor (that successor's to
   * stop), then end the run's trees for an end no terminal write of this execution made (a
   * pause, or a status another writer set). A stop that cannot be recorded leaves the run
   * running with its request, and a hold that cannot be written leaves it unfenced, so each is
   * logged as an error for the operator; the execution's own outcome stands.
   */
  exit(handedOff: boolean): Promise<void>;
  /** Record `cancelled` for a stop an operator requested, once the run's nodes have unwound. */
  recordRequestedStop(): Promise<void>;
}

/**
 * Wrap `callerDeps` for one execution. Each terminal write of the run's own row ends its trees
 * first (`endRunHere`). A child run's writes and reads pass straight through: its own
 * execution owns it.
 */
export function withOwnRun(callerDeps: WorkflowDeps): OwnRun {
  let owned: string | undefined;
  const { store } = callerDeps;
  const ending = async (id: string): Promise<void> => {
    if (id === owned) await endRunHere(store, id);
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
      if (id !== owned || status !== 'running') return status;
      // Only a running run can carry a request, so every other status reads in one query.
      const run = await store.getWorkflowRun(id);
      return run && readRunStopRequest(run.metadata) !== undefined ? 'cancelled' : status;
    },
  };
  const deps: WorkflowDeps = { ...callerDeps, store: overriding(store, overrides) };
  const recordRequestedStop = async (): Promise<void> => {
    if (owned === undefined) return;
    const run = await store.getWorkflowRun(owned);
    // A pause that won the race with the request is a stop too: the operator asked for one.
    if (!run || isTerminalRunStatus(run.status) || !readRunStopRequest(run.metadata)) return;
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
        await endRunHere(store, workflowRunId);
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
