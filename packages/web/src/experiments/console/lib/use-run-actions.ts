import { useState } from 'react';
import * as skill from '../skills';
import { HttpError, errorDetail } from './http';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { Run } from '../primitives/run';
import { refusedResume, resumeRefusalOf, type RefusedResume } from './resume-refusal';

export type RunAction = 'cancel' | 'resume' | 'abandon';
type ActionRun = Pick<Run, 'id' | 'workflow'>;

const CONFIRMATION: Record<Exclude<RunAction, 'resume'>, (run: ActionRun) => string> = {
  cancel: run => `Cancel the running ${run.workflow} run? It stops and cannot be resumed.`,
  abandon: run => `Abandon the ${run.workflow} run? It is cancelled and cannot be resumed.`,
};

/** Cancel and abandon end the run for good, so a stray click must not; resume needs no asking. */
function confirmed(action: RunAction, run: ActionRun): boolean {
  return action === 'resume' || globalThis.confirm(CONFIRMATION[action](run));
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
   * What the server said a resume started. A resumed run that fails again the same way
   * leaves the page unchanged, so the click needs its own acknowledgement.
   */
  notice: string | null;
  /** A cancel the server refused (409): no live owner answered, or it could not be stopped. */
  cancelRefused: boolean;
  /** The last resume the server refused; `error` holds its message. */
  resumeRefused: RefusedResume | null;
  call: (action: RunAction) => Promise<void>;
}

/**
 * Cancel, resume and abandon for one run, with the state a surface shows around them.
 * Every surface that offers one of these goes through here, so each asks before ending a
 * run and reports a refusal the same way. Demo runs short-circuit the backend calls.
 */
export function useRunActions(run: ActionRun): RunActions {
  const [busy, setBusy] = useState<RunAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelRefused, setCancelRefused] = useState(false);
  const [resumeRefused, setResumeRefused] = useState<RefusedResume | null>(null);
  const isDemo = run.id.startsWith('demo-');

  const call = async (action: RunAction): Promise<void> => {
    if (!isDemo && !confirmed(action, run)) return;
    setBusy(action);
    setError(null);
    setNotice(null);
    setResumeRefused(null);
    try {
      if (!isDemo) {
        if (action === 'cancel') await skill.cancelRun(run.id);
        if (action === 'resume') setNotice(await skill.resumeRun(run.id));
        if (action === 'abandon') await skill.abandonRun(run.id);
      }
      invalidate('runs');
      invalidate(K.railAttention);
      invalidate(K.run(run.id));
    } catch (e: unknown) {
      if (action === 'cancel' && e instanceof HttpError && e.status === 409) {
        setCancelRefused(true);
      }
      setResumeRefused(refusalOfAction(action, e));
      setError(errorDetail(e));
    } finally {
      setBusy(null);
    }
  };

  return { busy, error, notice, cancelRefused, resumeRefused, call };
}
