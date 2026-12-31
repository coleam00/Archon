import { holdUnconfirmed } from '@archon/workflows/run-hold';
import { describeHold } from '@archon/workflows/schemas/hold';
import { readRunEndUsage } from '@archon/workflows/run-end-usage';
import { executionClaim, type IWorkflowStore, type RunEndUsage } from '@archon/workflows/store';
import type { RunLiveOwner } from '@archon/core/services/run-live-owner';
import type { RunStopSignal } from '@archon/workflows/schemas/run-terminal-reason';
import { endNodeTreesWithProcess, recordNodeProcessTrees } from '@archon/workflows/subprocess';
import { createLogger } from '@archon/paths';
import { exitWithDrain } from './exit-with-drain';

// The signals this handler settles a run on are the ones it records as the stop
// reason's `signal`, so the set is derived from that contract, never re-listed.
type TerminationSignal = RunStopSignal;

export interface OwnedRunTerminationInput {
  store: Pick<IWorkflowStore, 'failWorkflowRun' | 'getWorkflowRun'> &
    Parameters<typeof holdUnconfirmed>[0] &
    Parameters<typeof readRunEndUsage>[0];
  /** The one run this process proved it executes. Never a conversation-wide lookup. */
  runId: string;
  /** The engine supplies this execution's claim; undefined until admission. */
  getExecutionClaim: () => string | null | undefined;
  /** A result settled by this process retains resource cleanup authority after the status write. */
  isExecutionSettled?: () => boolean;
  /** Logger module of the command that owns the run, so its lines name that command. */
  logModule: string;
  liveOwner: Pick<RunLiveOwner, 'close' | 'isStopRequested' | 'registerTerminationPreparation'>;
  /** Detached POSIX commands use separate, parent-owned process groups. */
  detachedProcessOwner: boolean;
  /**
   * Resources the forced exit would otherwise strand, because it skips the caller's
   * `finally`. Report its own failures; a rejection is dropped.
   */
  teardown?: (signal: TerminationSignal) => Promise<void>;
}

/**
 * Settle the owned run on SIGTERM/SIGINT, then exit (#1123): end its node trees, hold it for
 * any not confirmed gone, and only then record it `failed`. Returns the function that
 * removes the handlers; call it once the run's lifecycle is settled, so a late signal
 * never touches a settled run and repeated runs in one process do not stack handlers.
 *
 * Only a CLI process that executes exactly one run may install this: the handlers are
 * process-wide and end the process. A long-lived host running many runs must not.
 */
export function registerOwnedRunTermination(input: OwnedRunTerminationInput): () => void {
  const { runId, liveOwner } = input;
  const log = createLogger(input.logModule);
  const detached = input.detachedProcessOwner && process.platform !== 'win32';
  // A detached Windows owner runs in its Job Object (`claimDetachedRunProcessOwner`).
  if (input.detachedProcessOwner && !detached) endNodeTreesWithProcess();
  const detachedTrees = detached ? recordNodeProcessTrees({ mode: 'detached-posix' }) : undefined;
  const nodeTrees =
    detachedTrees ?? (input.detachedProcessOwner ? undefined : recordNodeProcessTrees());
  // The node trees the owner still holds, those its runs kept for their end included, are
  // stopped and listed for the controller to confirm gone (`prepareTermination`).
  const unregisterPreparation = detachedTrees
    ? liveOwner.registerTerminationPreparation(() => detachedTrees.prepareTermination())
    : undefined;
  let registered = true;
  let terminating = false;
  const cleanup = (signal: TerminationSignal): void => {
    if (!registered || terminating) return;
    terminating = true;
    let cleanupAllowed = true;
    log.info({ runId, signal }, 'workflow.process_terminating');
    settleOnSignal(input, signal, async () => {
      // Its handlers were removed meanwhile: the run settled, or another execution has it.
      return registered ? ((await nodeTrees?.end()) ?? []) : [];
    })
      .then(owned => {
        cleanupAllowed = owned;
      })
      .catch((err: unknown) => {
        const e = err as Error;
        cleanupAllowed = false;
        log.error(
          { err: e, errorType: e.constructor.name, runId },
          'workflow.termination_cleanup_failed'
        );
      })
      .then(() => {
        if (!registered || cleanupAllowed) return;
        console.error(
          `\nWARNING: run ${runId} could not be confirmed as owned on ${signal}; ` +
            'cleanup was skipped, so subprocesses and any isolation container may still be running. ' +
            `Inspect ownership before stopping them: archon workflow get ${runId}. ` +
            'Inspect containers with: docker ps -a --filter label=diy.archon.managed=true'
        );
      })
      .then(() => (registered && cleanupAllowed ? input.teardown?.(signal) : undefined))
      .catch(() => undefined)
      .then(async () => {
        // A detached cancel already rang the handoff frame and must keep its lease
        // open while the controller terminates this process tree. Every other
        // graceful signal rings ordinary attention before the forced exit.
        if (!liveOwner.isStopRequested()) await liveOwner.close();
      })
      .catch((error: unknown) => {
        log.error({ err: error as Error, runId }, 'workflow.live_owner_close_failed');
      })
      .finally(() => {
        // Drain queued output before exiting; a bare process.exit truncates it (#2400).
        void exitWithDrain(1);
      });
  };
  const sigtermHandler = (): void => {
    cleanup('SIGTERM');
  };
  const sigintHandler = (): void => {
    cleanup('SIGINT');
  };
  process.once('SIGTERM', sigtermHandler);
  process.once('SIGINT', sigintHandler);
  return () => {
    registered = false;
    process.off('SIGTERM', sigtermHandler);
    process.off('SIGINT', sigintHandler);
    unregisterPreparation?.();
    nodeTrees?.release();
  };
}

/**
 * Record what `signal` did to the owned run, and end the process's node trees (`endTrees`).
 * Resolves to whether this process still owned the run, and so may clean up after it.
 *
 * The trees end before `failed` is written: that write admits the next start, so what survived
 * must hold the run by then. The executor cannot see its nodes die first and win the write,
 * losing the stop reason: an ended owner lets no node settle and no run end (`NodeProcesses`).
 */
async function settleOnSignal(
  input: OwnedRunTerminationInput,
  signal: TerminationSignal,
  endTrees: () => Promise<string[]>
): Promise<boolean> {
  const { runId, store } = input;
  const log = createLogger(input.logModule);
  if (input.liveOwner.isStopRequested()) {
    // The exact-run controller has proved ownership and is terminating this process tree. It
    // records `cancelled`, or holds the run, only after termination; do not race it by
    // translating the operator's stop into generic failure.
    log.info({ runId, signal }, 'workflow.operator_stop_leaves_lifecycle_to_controller');
    await endTrees();
    return true;
  }
  const expectedExecutionClaim = input.getExecutionClaim();
  // Settled by this process, or not yet admitted: there is no run to fail.
  if (input.isExecutionSettled?.() || expectedExecutionClaim === undefined) {
    await endTrees();
    return true;
  }
  const run = await store.getWorkflowRun(runId);
  if (run?.status !== 'running' || executionClaim(run.metadata) !== expectedExecutionClaim)
    return false;
  const hold = await holdUnconfirmed(store, run, await endTrees());
  if (hold) console.error(`\nWARNING: on ${signal}, set ${describeHold(hold)}`);
  const fail = (usage: RunEndUsage | undefined): ReturnType<IWorkflowStore['failWorkflowRun']> =>
    store.failWorkflowRun(runId, `Process terminated (${signal})`, {
      exitReason: 'process_terminated',
      signal,
      expectedExecutionClaim,
      usage,
    });
  const { failed } = await fail((await readRunEndUsage(store, [runId])).get(runId)).catch(
    (err: unknown) => {
      // The stop must be recorded even when its spend cannot be, which is then unknown.
      log.error({ err, runId }, 'workflow.termination_usage_write_failed');
      return fail({ rows: [] });
    }
  );
  return failed;
}

/**
 * Let in-flight setup settle before failing the run. Exiting or racing setup
 * would leave Docker work running after the claim becomes available to a successor.
 */
export function registerResumePreparationTermination(): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const interrupt = (signal: TerminationSignal): void => {
    controller.abort(new Error(`Resume preparation interrupted (${signal})`));
  };
  const sigint = (): void => interrupt('SIGINT');
  const sigterm = (): void => interrupt('SIGTERM');
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  return {
    signal: controller.signal,
    dispose: () => {
      process.off('SIGINT', sigint);
      process.off('SIGTERM', sigterm);
    },
  };
}
