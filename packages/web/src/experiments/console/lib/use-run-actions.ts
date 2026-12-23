import { useState } from 'react';
import * as skill from '../skills';
import { errorDetail } from './http';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { Run } from '../primitives/run';
import { cancelRefusalOf, cancelRefusalNextIsAbandon } from './cancel-refusal';
import { refusedResume, resumeRefusalOf, type RefusedResume } from './resume-refusal';

export type RunAction = 'cancel' | 'pause' | 'resume' | 'restart' | 'abandon';
type ActionRun = Pick<Run, 'id' | 'workflow'>;

const CONFIRMATION: Record<'cancel' | 'abandon', (run: ActionRun) => string> = {
  cancel: run => `Cancel the ${run.workflow} run? It stops and cannot be resumed.`,
  abandon: run => `Abandon the ${run.workflow} run? It is cancelled and cannot be resumed.`,
};

/**
 * Cancel and abandon end the run for good, so a stray click must not; pause, resume and restart
 * end nothing (resume undoes a pause, a restart starts a new run beside the stopped one), so
 * they need no asking.
 */
function confirmed(action: RunAction, run: ActionRun): boolean {
  return action === 'cancel' || action === 'abandon'
    ? globalThis.confirm(CONFIRMATION[action](run))
    : true;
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
   * What the server said a cancel, pause or resume did. A cancelled run stops at its executor's
   * next check. A pause only takes effect once the running
   * nodes finish, and a resumed run that fails again the same way leaves the page unchanged,
   * so the click needs its own acknowledgement.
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
   * The restart this surface made, null before one: the run that replaces this one, to link,
   * or `newRunId: null` while its start waits for its host to prepare it.
   */
  restarted: { newRunId: string | null } | null;
  call: (action: RunAction) => Promise<void>;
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
 * Every surface that offers one of these goes through here, so each asks before ending a
 * run and reports a refusal the same way.
 */
export function useRunActions(run: ActionRun): RunActions {
  const [busy, setBusy] = useState<RunAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelOffersAbandon, setCancelOffersAbandon] = useState(false);
  const [resumeRefused, setResumeRefused] = useState<RefusedResume | null>(null);
  const [restarted, setRestarted] = useState<RunActions['restarted']>(null);

  const call = async (action: RunAction): Promise<void> => {
    if (!confirmed(action, run)) return;
    setBusy(action);
    setError(null);
    setNotice(null);
    setResumeRefused(null);
    try {
      if (action === 'cancel') setNotice(await skill.cancelRun(run.id));
      if (action === 'pause')
        setNotice(
          (await skill.pauseRun(run.id)).alreadyRequested
            ? 'A pause was already requested.'
            : 'Pause requested; the run pauses when its running nodes finish.'
        );
      if (action === 'resume') setNotice(await skill.resumeRun(run.id));
      if (action === 'restart') setRestarted({ newRunId: await skill.restartRun(run.id) });
      if (action === 'abandon') await skill.abandonRun(run.id);
      invalidate('runs');
      invalidate(K.railAttention);
      invalidate(K.run(run.id));
    } catch (e: unknown) {
      const cancelRefusal = action === 'cancel' ? cancelRefusalOf(e) : undefined;
      if (cancelRefusal !== undefined && cancelRefusalNextIsAbandon(cancelRefusal))
        setCancelOffersAbandon(true);
      setResumeRefused(refusalOfAction(action, e));
      setError(errorDetail(e));
    } finally {
      setBusy(null);
    }
  };

  return { busy, error, notice, cancelOffersAbandon, resumeRefused, restarted, call };
}
