/**
 * The runs answered in this tab that do not go on by themselves, each with the server's reply on
 * who continues it. Only the answer's reply says so, and its form is gone once the run is read
 * again, so the reply is kept in the store for every surface that shows the run. Nothing takes an
 * entry away when the run moves on: `isHeldAtAnswer` reads that from the run.
 */
import type { components } from '@/lib/api.generated';
import type { Run } from '../primitives/run';
import { patch, useEntity } from '../store/cache';
import { K } from '../store/keys';

type Continuation = Extract<
  components['schemas']['AttentionAnswerResult'],
  { answered: 'run' }
>['continuation'];
/** What must happen before an answered run goes on. */
export type OpenContinuation = Exclude<Continuation, { kind: 'scheduled' }>;

export interface AnsweredRun {
  /** The run as it was when it was answered. */
  run: Run;
  /** The pause that was answered. */
  occurrence: string;
  continuation: OpenContinuation;
}

const NONE: readonly AnsweredRun[] = [];

/** Keeps the reply to an answer, in place of an earlier one of the same run. */
export function keepAnsweredRun(run: Run, occurrence: string, continuation: Continuation): void {
  patch(K.answeredRuns, prev => {
    const others = ((prev as readonly AnsweredRun[] | undefined) ?? NONE).filter(
      entry => entry.run.id !== run.id
    );
    return continuation.kind === 'scheduled'
      ? others
      : [...others, { run, occurrence, continuation }];
  });
}

/** Every kept reply, also of runs that have since moved on (`isHeldAtAnswer`). */
export function useAnsweredRuns(): readonly AnsweredRun[] {
  const { data } = useEntity<readonly AnsweredRun[]>(K.answeredRuns, () => Promise.resolve(NONE), {
    enabled: false,
  });
  return data ?? NONE;
}

/**
 * Whether `run`, as last read, still sits at the pause `occurrence` with its answer recorded. The
 * status is checked because a run that goes on keeps its last wait on its row.
 */
export function isHeldAtAnswer(run: Run, occurrence: string): boolean {
  return (
    run.status === 'paused' &&
    run.wait?.kind === 'attention' &&
    run.wait.pauseId === occurrence &&
    run.wait.answer !== undefined
  );
}
