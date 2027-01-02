import { useEffect, useRef, useState } from 'react';
import * as skill from '../skills';
import { errorDetail } from './http';
import type { Run } from '../primitives/run';
import { useReportResult } from './action-results';
import { runChanged } from './changes';
import { cancelRefusalOf, cancelRefusalNextIsAbandon } from './cancel-refusal';
import { openStartName, whoseRestart, type RunRepair } from './run-repair';
import { refusedResume, resumeRefusalOf, type RefusedResume } from './resume-refusal';

export type RunAction = 'cancel' | 'pause' | 'resume' | 'restart' | 'abandon';
export type ActionRun = Pick<Run, 'id' | 'workflow'>;

/**
 * What abandoning the run leaves behind: its open restart, and how to drop one that waits. The
 * server is asked at the click, since a restart made or started elsewhere changes nothing the
 * page listens to. A failed read says so and still lets the operator abandon: it is the way out
 * of a run nothing else can end.
 */
async function leftRestart(runId: string): Promise<string> {
  let open: Run['openRestart'];
  try {
    open = (await skill.getRun(runId)).run.openRestart;
  } catch (e: unknown) {
    return ` The console could not check whether a restart of it is open; one that is keeps running. (${errorDetail(e)})`;
  }
  if (open === undefined) return '';
  const restart = openStartName(open);
  return open.withdrawCommand === undefined
    ? ` Its restart ${restart} keeps running.`
    : ` Its restart (${restart}) still waits to start and will run. To drop it: ${open.withdrawCommand}`;
}

/**
 * Throws when something already does the failed run's work again or waits to, or nothing of it is left to do,
 * since a resume or a restart would do, and pay for, the work twice. Read at the click for the
 * reason `leftRestart` gives. A failed read refuses as well: unlike an abandon, both can wait until
 * the console knows. A restart of a run whose own restart is open passes: the server answers it
 * with that restart and starts nothing.
 */
async function refuseNeedlessRepeat(action: 'resume' | 'restart', runId: string): Promise<void> {
  const refused = action === 'resume' ? 'Not resumed' : 'Not restarted';
  let run: Run;
  try {
    run = (await skill.getRun(runId)).run;
  } catch (e: unknown) {
    throw new Error(
      `${refused}: the console could not check whether its work is already done or being done again. (${errorDetail(e)})`,
      { cause: e }
    );
  }
  if (action === 'restart' && run.repair?.by === 'restart' && run.repair.of === run.id) return;
  if (run.repair) throw new Error(`${refused}. ${besideRepair(run.id, run.repair)}`);
  if (run.failureClosed) throw new Error(`${refused}: ${run.failureClosed}`);
}

/** Why a resume or a restart of run `runId` would do its work twice. */
function besideRepair(runId: string, repair: RunRepair): string {
  if (repair.by === 'run')
    return `Run ${repair.runId} is already doing this run's work again, and both would have done it.`;
  if (repair.by === 'start')
    return `A superseding start (${openStartName(repair.start)}) waits to start, and both would have done this run's work.`;
  const restart = `${whoseRestart(runId, repair)} (${openStartName(repair.restart)})`;
  return repair.restart.withdrawCommand === undefined
    ? `${restart} is already doing this run's work again, and both would have done it.`
    : `${restart} is open and waits to start, and both would have done this run's work.`;
}

/**
 * What to ask before `action`, null for one that needs no asking. Cancel and abandon end the run
 * for good, so a stray click must not; pause, resume and restart end nothing (resume undoes a
 * pause, a restart starts a new run beside the stopped one).
 */
async function questionBefore(action: RunAction, run: ActionRun): Promise<string | null> {
  switch (action) {
    case 'cancel':
      return `Cancel the ${run.workflow} run? It stops and cannot be resumed.`;
    case 'abandon':
      return `Abandon the ${run.workflow} run? It is cancelled and cannot be resumed.${await leftRestart(run.id)}`;
    default:
      return null;
  }
}

/** What the console does with a resume the server refused; null for any other failure. */
function refusalOfAction(action: RunAction, error: unknown): RefusedResume | null {
  const refusal = action === 'resume' ? resumeRefusalOf(error) : undefined;
  return refusal === undefined ? null : refusedResume(refusal);
}

export interface RunActions {
  busy: RunAction | null;
  error: string | null;
  /**
   * What the server said a cancel, pause, resume or abandon did. A cancelled run stops at its
   * executor's next check. A pause only takes effect once what is running finishes, and a resumed
   * run that fails again the same way leaves the page unchanged, so the click needs its own
   * acknowledgement. A cancel or an abandon also says what it left behind; an abandon that left
   * nothing says nothing, since the operator has just confirmed it.
   */
  notice: string | null;
  /**
   * The server refused a cancel because no live owner answered or it could not be stopped,
   * so abandon is the next step; `error` holds the refusal's message.
   */
  cancelOffersAbandon: boolean;
  /** The last resume the server refused; `error` holds its message. */
  resumeRefused: RefusedResume | null;
  /**
   * The restart this surface made, null before one. Only an `admitted` one has a run to link:
   * no run has a queued one's `newRunId` yet.
   */
  restarted: skill.Restarted | null;
  call: (action: RunAction) => Promise<void>;
}

/** What the last action did, as `ActionFeedback` words it. */
export type ActionResult = Pick<RunActions, 'notice' | 'error' | 'resumeRefused' | 'restarted'>;

const NO_RESULT: ActionResult = {
  notice: null,
  error: null,
  resumeRefused: null,
  restarted: null,
};

/**
 * Sends `action` to the server and returns what there is to show for it. A resume or a
 * restart first checks whether the run's work is done or being done again, and sends nothing when
 * it is.
 */
async function perform(action: RunAction, runId: string): Promise<Partial<ActionResult>> {
  switch (action) {
    case 'cancel':
      return { notice: await skill.cancelRun(runId) };
    case 'pause':
      return {
        notice: (await skill.pauseRun(runId)).alreadyRequested
          ? 'A pause was already requested.'
          : 'Pause requested; the run pauses when its running nodes, loop rounds and list items finish.',
      };
    case 'resume':
      await refuseNeedlessRepeat(action, runId);
      return { notice: await skill.resumeRun(runId) };
    case 'restart':
      await refuseNeedlessRepeat(action, runId);
      return { restarted: await skill.restartRun(runId) };
    case 'abandon':
      return { notice: await skill.abandonRun(runId) };
  }
}

/**
 * Which endings a surface offers for `run`; the server decides which one applies, and nothing
 * here claims a process is alive. Cancel comes first for any active run not already asked to
 * stop, whatever it waits for. Abandon follows once the server refused a cancel and named it
 * (`cancelOffersAbandon`), or reports the owner unreachable. It is also offered directly for a
 * failed run, and at a question or a provider limit, where usually no process executes the run.
 */
export function offeredEndings(
  run: Run,
  cancelOffersAbandon: boolean
): { cancel: boolean; abandon: boolean } {
  const active = run.status === 'running' || run.status === 'paused';
  const cancel = active && run.stopping !== true;
  const idleWait =
    run.status === 'paused' &&
    (run.attention?.kind === 'attention' || run.attention?.kind === 'usage_limit');
  return {
    cancel,
    abandon:
      run.status === 'failed' ||
      (active && (cancelOffersAbandon || run.ownerObservation === 'unreachable')) ||
      (cancel && idleWait),
  };
}

/**
 * Cancel, pause, resume, restart and abandon for one run, with the state a surface shows around them.
 * Every surface that offers one of these goes through here, so each asks before ending a run,
 * checks that a run's work is neither done nor being done again before resuming or restarting it,
 * and reports a refusal the same way. The result also goes to the card's keeper (`CardResults`), if
 * there is one: the action may close the card that shows it.
 */
export function useRunActions(run: ActionRun): RunActions {
  const [busy, setBusy] = useState<RunAction | null>(null);
  const [result, setResult] = useState<ActionResult>(NO_RESULT);
  const [cancelOffersAbandon, setCancelOffersAbandon] = useState(false);
  const report = useReportResult();
  // The question can come after a read: one about a run the operator has left is not asked.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return (): void => {
      left.current = true;
    };
  }, []);

  // Called from `call`, never an effect: the list can drop the card before the server answers.
  // The card goes on showing a restart it made, since its start stands whatever is done to this
  // run next; the keeper hears only what this action did.
  const show = (did: Partial<ActionResult>): void => {
    const next = { ...NO_RESULT, ...did };
    setResult({ ...next, restarted: next.restarted ?? result.restarted });
    report?.(run, next);
  };

  const call = async (action: RunAction): Promise<void> => {
    setBusy(action);
    try {
      const question = await questionBefore(action, run);
      if (question !== null && (left.current || !globalThis.confirm(question))) return;
      show({});
      show(await perform(action, run.id));
    } catch (e: unknown) {
      const cancelRefusal = action === 'cancel' ? cancelRefusalOf(e) : undefined;
      if (cancelRefusal !== undefined && cancelRefusalNextIsAbandon(cancelRefusal))
        setCancelOffersAbandon(true);
      show({ error: errorDetail(e), resumeRefused: refusalOfAction(action, e) });
    } finally {
      setBusy(null);
    }
    // After a refusal too: it can mean that what the page shows of the run is out of date.
    runChanged(run.id);
  };

  return { busy, ...result, cancelOffersAbandon, call };
}
