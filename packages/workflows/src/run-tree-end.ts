/**
 * The end of a run's execution in this process ends what its host nodes left running
 * (`endRunProcessTrees`). What cannot be confirmed gone is fenced by a run hold (`setRunHold`)
 * before the run's own terminal write commits, so no admission ever sees the run ended and
 * unheld while its commands may still write its checkout. The hold stays until an operator who
 * stopped them withdraws it.
 */
import type { WorkflowDeps } from './deps';
import type { IWorkflowStore } from './store';
import { holdScopeFlags } from './schemas/hold';
import { endRunProcessTrees } from './subprocess';

/** The reason a run hold records: the run, its checkout and every tree not confirmed gone. */
export function runHoldReason(
  runId: string,
  workingPath: string | null,
  unconfirmed: readonly string[]
): string {
  const where = workingPath === null ? '' : ` in ${workingPath}`;
  return (
    `Run ${runId} ended without its host commands confirmed stopped${where}: ` +
    `${unconfirmed.join('; ')}. Its resource slots and checkout stay occupied. ` +
    `Stop those processes, then withdraw this hold: archon hold withdraw ${holdScopeFlags({ scope: 'run', runId })}`
  );
}

/** End the run's trees here and, when any is not confirmed gone, hold the run. */
async function endRunHere(deps: WorkflowDeps, runId: string): Promise<void> {
  const unconfirmed = await endRunProcessTrees(runId);
  if (unconfirmed.length === 0) return;
  const run = await deps.store.getWorkflowRun(runId);
  await deps.store.setRunHold(runId, runHoldReason(runId, run?.working_path ?? null, unconfirmed));
}

/**
 * The executor's deps for one execution: each terminal write of the run's own row ends its
 * trees first, and holds the run when they cannot be confirmed gone (`endRunHere`). The run's
 * id is known once admission names it (`own`); a write before then has started no node. A
 * child run's writes pass straight through: its own execution ends its trees. `endAtExit`
 * covers the ends no terminal write of this execution made: a pause, or a status another
 * writer set (an abandon, a fan-out cancel).
 */
export function withRunProcessTreeEnd(callerDeps: WorkflowDeps): {
  deps: WorkflowDeps;
  own(runId: string): void;
  endAtExit(): Promise<void>;
} {
  let owned: string | undefined;
  const ending = async (id: string): Promise<void> => {
    if (id === owned) await endRunHere(callerDeps, id);
  };
  const { store } = callerDeps;
  // Delegating to the store keeps every other method, a test double's prototype ones too.
  const ended: Pick<
    IWorkflowStore,
    'completeWorkflowRun' | 'failWorkflowRun' | 'cancelWorkflowRun'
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
  };
  return {
    deps: {
      ...callerDeps,
      store: Object.assign(Object.create(store) as IWorkflowStore, ended),
    },
    own: runId => {
      owned = runId;
    },
    endAtExit: async () => {
      if (owned !== undefined) await endRunHere(callerDeps, owned);
    },
  };
}
